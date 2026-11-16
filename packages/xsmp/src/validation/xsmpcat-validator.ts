import { VisibilityCache } from '../workspace/visibility-cache.js';
import {
    AstUtils, MultiMap, type ValidationAcceptor, type ValidationChecks, WorkspaceCache, diagnosticData,
    type AstNode, type Properties,
    type AstNodeDescription, type LangiumDocument
} from 'langium';
import * as ast from '../generated/ast-partial.js';
import type { XsmpcatServices } from '../xsmpcat-module.js';
import * as XsmpUtils from '../utils/xsmp-utils.js';
import * as Solver from '../utils/solver.js';
import * as IssueCodes from './xsmpcat-issue-codes.js';
import { isBuiltinLibrary } from '../builtins.js';
import { isFloatingType, PTK } from '../utils/primitive-type-kind.js';
import { DiagnosticTag, Location } from 'vscode-languageserver';
import { VisibilityKind } from '../utils/visibility-kind.js';
import { getParameterDefaultIssue } from './parameter-validation.js';
import { type DocumentationHelper } from '../utils/documentation-helper.js';
import { type AttributeHelper } from '../utils/attribute-helper.js';
import type { ProjectManager } from '../workspace/project-manager.js';
import type { XsmpIndexManager } from '../workspace/index-manager.js';
import { checkName, checkUniqueDocumentName } from './name-validator-utils.js';

/**
 * Register custom validation checks.
 */
export function registerXsmpcatValidationChecks(services: XsmpcatServices) {
    const registry = services.validation.ValidationRegistry,
        validator = services.validation.XsmpcatValidator,
        checks: ValidationChecks<ast.XsmpAstType> = {

            NamedElement: validator.checkNamedElement,
            Attribute: validator.checkAttribute,
            Constant: validator.checkConstant,
            Field: validator.checkField,
            Enumeration: validator.checkEnumeration,
            Float: validator.checkFloat,
            Integer: validator.checkInteger,
            Type: validator.checkType,
            Association: validator.checkAssociation,
            Container: validator.checkContainer,
            NamedElementWithMultiplicity: validator.checkNamedElementWithMultiplicity,
            Interface: validator.checkInterface,
            Component: validator.checkComponent,
            Structure: validator.checkStructure,
            Class: validator.checkClass,
            EventType: validator.checkEventType,
            NativeType: validator.checkNativeType,
            EventSink: validator.checkEventSink,
            EventSource: validator.checkEventSource,
            StringType: validator.checkString,
            ArrayType: validator.checkArrayType,
            AttributeType: validator.checkAttributeType,
            EntryPoint: validator.checkEntryPoint,
            Service: validator.checkService,
            Catalogue: validator.checkCatalogue,
            Property: validator.checkProperty,
            Reference: validator.checkReference,
            ValueReference: validator.checkValueReference,
            Operation: validator.checkOperation,
            Parameter: validator.checkParameter,
            ReturnParameter: validator.checkReturnParameter,
            PrimitiveType: validator.checkPrimitiveType,
            Namespace: validator.checkNamespace,
        };
    registry.register(checks, validator, 'fast');
}

const validUsages = new Set(['NamedElement', 'Array', 'Association', 'AttributeType', 'Catalogue',
        'Class', 'Component', 'Constant', 'Container', 'Document', 'EntryPoint', 'Enumeration',
        'EnumerationLiteral', 'EventSink', 'EventSource', 'EventType', 'Exception', 'Field', 'Float',
        'Integer', 'Interface', 'LanguageType', 'Model', 'Namespace', 'NativeType', 'Operation', 'Parameter',
        'PrimitiveType', 'Property', 'ReferenceType', 'Reference', 'Service', 'SimpleType', 'String',
        'Structure', 'Type', 'ValueReference', 'ValueType', 'VisibilityElement']);

/**
 * The problematic fields (if any) transitively reachable from a Field's type: the first field, in
 * declaration order, that is directly non-ValueType, and independently the first field that is
 * directly (or via an array item type) String8.
 */
interface FieldIssues {
    readonly nonValueTypeField?: ast.Field;
    readonly string8Field?: ast.Field;
}

interface FieldSummary extends FieldIssues {
    readonly isString8: boolean;
}

/** Cache completed DAG nodes only; an unfinished cycle never contributes a cached result. */
function cacheAcyclicGraph<T>(root: ast.Type, cache: WorkspaceCache<ast.Type, T>,
    children: (type: ast.Type) => ast.Type[], summarize: (type: ast.Type) => T): boolean {
    if (cache.has(root)) return true;
    const active = new Set<ast.Type>([root]);
    const stack = [{ type: root, children: children(root), index: 0 }];
    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.index < frame.children.length) {
            const child = frame.children[frame.index++];
            if (cache.has(child)) continue;
            if (active.has(child)) return false;
            active.add(child);
            stack.push({ type: child, children: children(child), index: 0 });
        } else {
            cache.set(frame.type, summarize(frame.type));
            active.delete(frame.type);
            stack.pop();
        }
    }
    return true;
}

/**
 * Implementation of custom validations.
 */
export class XsmpcatValidator {
    protected readonly indexManager: XsmpIndexManager;
    protected readonly globalCache: WorkspaceCache<string, MultiMap<string, AstNodeDescription>>;
    protected readonly visibleCache: VisibilityCache<MultiMap<string, AstNodeDescription>>;
    protected readonly catalogueCycleCache: VisibilityCache<Map<string, AstNodeDescription[]>>;
    protected readonly fieldIssuesCache: WorkspaceCache<ast.Type, FieldSummary>;
    protected readonly cyclicFieldIssuesCache: WorkspaceCache<ast.Type, FieldSummary>;
    protected readonly acyclicTypesCache: WorkspaceCache<ast.Type, true>;
    protected readonly docHelper: DocumentationHelper;
    protected readonly attrHelper: AttributeHelper;
    protected readonly projectManager: ProjectManager;

    constructor(services: XsmpcatServices) {
        this.indexManager = services.shared.workspace.IndexManager as XsmpIndexManager;
        this.globalCache = new WorkspaceCache<string, MultiMap<string, AstNodeDescription>>(services.shared);
        this.visibleCache = new VisibilityCache<MultiMap<string, AstNodeDescription>>();
        this.catalogueCycleCache = new VisibilityCache<Map<string, AstNodeDescription[]>>();
        this.fieldIssuesCache = new WorkspaceCache<ast.Type, FieldSummary>(services.shared);
        this.cyclicFieldIssuesCache = new WorkspaceCache<ast.Type, FieldSummary>(services.shared);
        this.acyclicTypesCache = new WorkspaceCache<ast.Type, true>(services.shared);
        this.docHelper = services.shared.DocumentationHelper;
        this.attrHelper = services.shared.AttributeHelper;
        this.projectManager = services.shared.workspace.ProjectManager;
    }

    private computeUuidsForTypes(): MultiMap<string, AstNodeDescription> {
        const map = new MultiMap<string, AstNodeDescription>();
        for (const type of this.indexManager.allElements(ast.Type.$type)) {
            if (type.node) {
                const uuid = this.docHelper.getUuid(type.node as ast.Type)?.toString().trim();
                if (XsmpUtils.isUUID(uuid)) {
                    map.add(uuid, type);
                }
            }
        }
        return map;
    }

    private computeServiceNames(): MultiMap<string, AstNodeDescription> {
        const map = new MultiMap<string, AstNodeDescription>();
        for (const type of this.indexManager.allElements(ast.Service.$type)) {
            const service = type.node as ast.Service;
            if (service.name) {
                map.add(service.name, type);
            }
        }
        return map;
    }

    private computeVisibleNames(document: LangiumDocument): MultiMap<string, AstNodeDescription> {
        const map = new MultiMap<string, AstNodeDescription>();
        for (const element of this.indexManager.allElements(ast.NamedElement.$type, this.projectManager.getVisibleUris(document))) {
            map.add(element.name, element);
        }
        return map;
    }

    private computeVisibleCatalogueUris(document: LangiumDocument): Set<string> {
        return new Set(this.projectManager.getVisibleUris(document));
    }

    private computeCatalogueCycles(document: LangiumDocument): Map<string, AstNodeDescription[]> {
        const visibleUris = this.computeVisibleCatalogueUris(document);
        const catalogueDescriptions = this.indexManager.allElements(ast.Catalogue.$type, visibleUris)
            .filter((description): description is AstNodeDescription & { node: ast.Catalogue } => ast.isCatalogue(description.node))
            .toArray();
        const descriptionByUri = new Map<string, AstNodeDescription & { node: ast.Catalogue }>();
        for (const description of catalogueDescriptions) {
            descriptionByUri.set(description.documentUri.toString(), description);
        }

        const graph = new Map<string, string[]>();
        for (const description of catalogueDescriptions) {
            const dependencies = [...this.indexManager.getReferencedDocumentUris(AstUtils.getDocument(description.node), visibleUris)]
                .filter(uri => uri !== description.documentUri.toString() && descriptionByUri.has(uri));
            graph.set(description.documentUri.toString(), dependencies);
        }

        const cycles = new Map<string, AstNodeDescription[]>();
        for (const component of this.computeStronglyConnectedComponents(graph)) {
            if (component.length < 2) {
                continue;
            }
            const componentDescriptions = component
                .map(uri => descriptionByUri.get(uri))
                .filter((description): description is AstNodeDescription & { node: ast.Catalogue } => description !== undefined);
            for (const description of componentDescriptions) {
                cycles.set(
                    description.documentUri.toString(),
                    componentDescriptions.filter(other => other.documentUri.toString() !== description.documentUri.toString()),
                );
            }
        }

        return cycles;
    }

    private computeStronglyConnectedComponents(graph: ReadonlyMap<string, readonly string[]>): string[][] {
        let index = 0;
        const stack: string[] = [];
        const indices = new Map<string, number>();
        const lowLinks = new Map<string, number>();
        const onStack = new Set<string>();
        const components: string[][] = [];

        const visit = (node: string): void => {
            indices.set(node, index);
            lowLinks.set(node, index);
            index += 1;
            stack.push(node);
            onStack.add(node);

            for (const dependency of graph.get(node) ?? []) {
                if (!indices.has(dependency)) {
                    visit(dependency);
                    lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(dependency)!));
                } else if (onStack.has(dependency)) {
                    lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(dependency)!));
                }
            }

            if (lowLinks.get(node) !== indices.get(node)) {
                return;
            }

            const component: string[] = [];
            let current: string | undefined;
            do {
                current = stack.pop();
                if (current === undefined) {
                    break;
                }
                onStack.delete(current);
                component.push(current);
            } while (current !== node);

            components.push(component);
        };

        for (const node of graph.keys()) {
            if (!indices.has(node)) {
                visit(node);
            }
        }

        return components;
    }
    private getDuplicatedName(element: ast.Type | ast.Namespace): readonly AstNodeDescription[] {
        const document = AstUtils.getDocument(element);
        const visibleUris = this.projectManager.getVisibleUris(document);
        return this.visibleCache.get(visibleUris, () => this.computeVisibleNames(document)).get(XsmpUtils.fqn(element));
    }

    checkNamedElement(element: ast.NamedElement, accept: ValidationAcceptor): void {
        checkName(accept, element, element.name, ast.NamedElement.name, { allowCppKeywords: false, required: false });
        this.checkAttributes(element, accept);
    }

    private checkAttributes(element: ast.NamedElement | ast.ReturnParameter, accept: ValidationAcceptor) {
        const visited = new Set<ast.AttributeType>();
        for (const metadata of element.attributes) {
            const attribute = metadata as ast.Attribute;
            if (!attribute.type) {
                accept('error', 'Missing type.', { node: attribute, keyword: '@' });
            }
            else if (this.checkTypeReference(accept, attribute, attribute.type.ref, ast.Attribute.type)) {
                const type = attribute.type.ref as ast.AttributeType,
                    usages = this.docHelper.getUsages(type);

                if (usages?.every(t => !XsmpUtils.isAttributeUsageOf(element, t.toString().trim()))) {
                    accept('warning', `This annotation is disallowed for element of type ${XsmpUtils.getNodeType(element)}.`,
                        { node: attribute, data: diagnosticData(IssueCodes.InvalidAttribute) });
                }

                if (!this.docHelper.allowMultiple(type) && visited.has(type)) {
                    accept('warning', 'Duplicated annotation of a non-repeatable type. Only annotation types marked with \'@allowMultiple\' can be used multiple times on a single target.',
                        { node: attribute, data: diagnosticData(IssueCodes.InvalidAttribute) });
                }
                visited.add(type);
            }
        }
    }
    public static getReferenceType(type: string, property: string): string {
        if (type === ast.Attribute.$type && property === ast.Attribute.type) {
            return ast.AttributeType.$type;
        }
        if (type === ast.Class.$type && property === ast.Class.base) {
            return ast.Class.$type;
        }
        if (
            (type === ast.Interface.$type && property === ast.Interface.base)
            || (type === ast.Model.$type && property === ast.Component.interface)
            || (type === ast.Service.$type && property === ast.Component.interface)
        ) {
            return ast.Interface.$type;
        }
        if (type === ast.Reference.$type && property === ast.Reference.interface) {
            return ast.ReferenceType.$type;
        }
        if (type === ast.Model.$type && property === ast.Component.base) {
            return ast.Model.$type;
        }
        if (type === ast.Service.$type && property === ast.Component.base) {
            return ast.Service.$type;
        }
        if (
            (type === ast.ArrayType.$type && property === ast.ArrayType.itemType)
            || (type === ast.ValueReference.$type && property === ast.ValueReference.type)
            || (type === ast.AttributeType.$type && property === ast.AttributeType.type)
        ) {
            return ast.ValueType.$type;
        }
        if (
            (type === ast.Integer.$type && property === ast.Integer.primitiveType)
            || (type === ast.Float.$type && property === ast.Float.primitiveType)
        ) {
            return ast.PrimitiveType.$type;
        }
        if (
            (type === ast.EventType.$type && property === ast.EventType.eventArgs)
            || (type === ast.Constant.$type && property === ast.Constant.type)
        ) {
            return ast.SimpleType.$type;
        }
        if (
            (type === ast.Parameter.$type && property === ast.Parameter.type)
            || (type === ast.ReturnParameter.$type && property === ast.ReturnParameter.type)
            || (type === ast.Association.$type && property === ast.Association.type)
            || (type === ast.Field.$type && property === ast.Field.type)
            || (type === ast.Property.$type && property === ast.Property.type)
        ) {
            return ast.LanguageType.$type;
        }
        if (type === ast.Container.$type && property === ast.Container.type) {
            return ast.ReferenceType.$type;
        }
        if (type === ast.Container.$type && property === ast.Container.defaultComponent) {
            return ast.Component.$type;
        }
        if (
            (type === ast.EventSink.$type && property === ast.EventSink.type)
            || (type === ast.EventSource.$type && property === ast.EventSource.type)
        ) {
            return ast.EventType.$type;
        }
        if (
            (type === ast.Operation.$type && property === ast.Operation.raisedException)
            || (type === ast.Property.$type && property === ast.Property.getRaises)
            || (type === ast.Property.$type && property === ast.Property.setRaises)
            || (type === ast.Exception.$type && property === ast.Class.base)
        ) {
            return ast.Exception.$type;
        }
        throw new Error(`${type}:${property} is not a valid reference id.`);
    }

    checkTypeReference<T extends AstNode, U extends ast.Type>(accept: ValidationAcceptor, node: T, reference: U | undefined, property: Properties<T>, index?: number): reference is U {

        if (!reference) {
            return false;
        }

        const expectedType = XsmpcatValidator.getReferenceType(node.$type, property);

        if (!ast.reflection.isSubtype(reference.$type, expectedType)) {
            accept('error', `The type ${reference.$type} is not a sub type of ${expectedType}.`, { node, property, index });
            return false;
        }
        if (!XsmpUtils.isTypeVisibleFrom(node, reference)) {
            accept('error', `The ${reference.$type} ${XsmpUtils.fqn(reference)} is not visible.`,
                { node, property, index, data: diagnosticData(IssueCodes.TypeNotVisible) });
        }
        const deprecated = this.docHelper.getDeprecated(reference);
        if (deprecated) {
            accept('warning', deprecated.toString().length > 0 ? `Deprecated: ${deprecated.toString()}` : 'Deprecated.', { node, property, index, tags: [DiagnosticTag.Deprecated] });
        }
        return true;
    }

    checkFieldReference<N extends AstNode>(accept: ValidationAcceptor, node: N, field: ast.NamedElement | undefined, property: Properties<N>, index?: number): field is ast.Field {

        if (!field) { return false; }

        if (field.$type !== ast.Field.$type) {
            accept('error', 'Expecting a Field.', { node, property, index });
            return false;
        }

        if (node.$container !== field.$container && XsmpUtils.getRealVisibility(field) === VisibilityKind.private) { accept('error', 'The Field is not visible.', { node, property, index, data: diagnosticData(IssueCodes.FieldNotVisible) }); }

        const deprecated = this.docHelper.getDeprecated(field);
        if (deprecated) {
            accept('warning', deprecated.toString().length > 0 ? `Deprecated: ${deprecated.toString()}` : 'Deprecated.', { node, property, index, tags: [DiagnosticTag.Deprecated] });
        }
        return true;
    }

    checkExpression(
        type: ast.Type | PTK | undefined,
        expression: ast.Expression | undefined,
        accept: ValidationAcceptor,
    ): boolean | bigint | number | string | ast.EnumerationLiteral | undefined {

        if (!expression || !type) { return; }

        if (ast.isArrayType(type)) {
            if (ast.isCollectionLiteral(expression)) {
                const arraySize = Solver.getValue(type.size)?.integralValue(PTK.UInt64)?.getValue();
                if (arraySize !== undefined) {
                    const collectionSize = expression.elements.length,
                        size = Math.min(collectionSize, Number(arraySize));
                    for (let i = 0; i < size; ++i) { this.checkExpression(type.itemType?.ref, expression.elements[i], accept); }
                    const more = expression.elements.at(Number(arraySize));
                    if (more) {
                        accept('error', `The array type expect ${arraySize} element(s), got ${collectionSize} element(s).`, { node: more });
                    }
                    else if (collectionSize < arraySize && collectionSize !== 0) {
                        accept('warning', `Partial initialization, the array type expect ${arraySize} element(s), got ${collectionSize} element(s).`, { node: expression });
                    }
                }
            }
            else {
                accept('error', 'An array shall be initialized with a collection.', { node: expression });
            }
        }

        else if (ast.isStructure(type)) {
            if (ast.isCollectionLiteral(expression)) {
                const fields = this.attrHelper.getAllFields(type).toArray(),
                    fieldCount = fields.length,
                    collectionSize = expression.elements.length,
                    size = Math.min(collectionSize, fieldCount);
                for (let i = 0; i < size; ++i) {
                    let exp: ast.Expression | undefined = expression.elements[i];
                    const field = fields[i];
                    if (ast.isDesignatedInitializer(exp)) {
                        if (exp.field?.ref !== field) {
                            accept('error', `Invalid field name, expecting ${field.name}.`, { node: exp, property: ast.DesignatedInitializer.field, data: diagnosticData(IssueCodes.InvalidFieldName) });
                        }
                        if (!exp.expr) {
                            accept('error', 'A designated initializer requires a value.', { node: exp, data: diagnosticData(IssueCodes.MissingValue) });
                        }
                        exp = exp.expr;
                    }
                    const fieldType = field.type?.ref;
                    if (ast.isValueType(fieldType)) {
                        this.checkExpression(fieldType, exp, accept);
                    }
                }
                const more = expression.elements.at(Number(fieldCount));
                if (more) {
                    accept('error', `The structure type expect ${fieldCount} element(s), got ${collectionSize} element(s).`, { node: more });
                }
                else if (collectionSize < fieldCount && collectionSize !== 0) {
                    accept('warning', `Partial initialization, the structure type expect ${fieldCount} element(s), got ${collectionSize} element(s).`, { node: expression });
                }
            }
            else {
                accept('error', `A ${type.$type} shall be initialized with a collection.`, { node: expression });
            }
        }
        else {
            return Solver.getValueAs(expression, type, accept)?.getValue();
        }
        return undefined;
    }

    checkAttribute(attribute: ast.Attribute, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, attribute, attribute.type?.ref, ast.Attribute.type)) {
            const attributeType = attribute.type.ref as ast.AttributeType;
            if (attribute.value) { this.checkExpression(attributeType.type?.ref, attribute.value, accept); }
            else if (!attributeType.default) { accept('error', 'A value is required.', { node: attribute, property: ast.Attribute.value, data: diagnosticData(IssueCodes.MissingValue) }); }
        }
    }

    checkConstant(constant: ast.Constant, accept: ValidationAcceptor): void {

        if (this.checkTypeReference(accept, constant, constant.type?.ref, ast.Constant.type)) {
            const type = constant.type.ref as ast.PrimitiveType;
            if (constant.value) {
                this.checkExpression(type, constant.value, accept);
            }
            else {
                accept('error', 'A Constant must have an initialization value.', { node: constant, keyword: 'constant', data: diagnosticData(IssueCodes.MissingValue) });
            }
        }
    }

    checkField(field: ast.Field, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, field, field.type?.ref, ast.Field.type)) {
            const type = field.type.ref;
            const issues: FieldSummary = ast.isValueType(type) ? this.getFieldIssues(type) : { isString8: false };
            if (ast.isComponent(field.$container)) {
                if (!ast.isValueType(type)) {
                    accept('error', 'A Field of a Model or Service shall have a ValueType type.', { node: field, property: ast.Field.type });
                }
                else {
                    const { nonValueTypeField, string8Field } = issues;
                    if (nonValueTypeField) {
                        accept('error', 'A Field of a Model or Service shall not use a type containing non-ValueType fields.', {
                            node: field,
                            property: ast.Field.type,
                            relatedInformation: this.getFieldRelatedInformation(nonValueTypeField, 'Non-ValueType')
                        });
                    }

                    if (issues.isString8) {
                        accept('error', 'A Field of a Model or Service shall not use the String8 type.', { node: field, property: ast.Field.type });
                    }
                    else if (string8Field) {
                        accept('error', 'A Field of a Model or Service shall not use a type containing a String8 field.', {
                            node: field,
                            property: ast.Field.type,
                            relatedInformation: this.getFieldRelatedInformation(string8Field, 'String8')
                        });
                    }
                }
            }
            else if (!ast.isValueType(type)) {
                accept('warning', 'Field type is not a ValueType. This is allowed outside Model/Service but is not SMP compatible.', { node: field, property: ast.Field.type });
            }
            else if (issues.isString8) {
                accept('warning', 'Field type is String8. This is allowed outside Model/Service but is not SMP compatible.', { node: field, property: ast.Field.type });
            }
            else {
                const { string8Field } = issues;
                if (string8Field) {
                    accept('warning', 'Field type contains a String8 field. This is allowed outside Model/Service but is not SMP compatible.', {
                        node: field,
                        property: ast.Field.type,
                        relatedInformation: this.getFieldRelatedInformation(string8Field, 'String8')
                    });
                }
            }

            if (ast.isValueType(type)) {
                this.checkExpression(type, field.default, accept);
            }
        }
    }

    private getFieldIssues(type: ast.Type): FieldSummary {
        const cached = this.fieldIssuesCache.get(type) ?? this.cyclicFieldIssuesCache.get(type);
        if (cached) return cached;
        if (cacheAcyclicGraph(type, this.fieldIssuesCache,
            node => this.fieldDependencies(node), node => this.summarizeFields(node))) {
            return this.fieldIssuesCache.get(type)!;
        }
        // Keep cyclic root summaries separate: descendants cannot reuse their root-specific witnesses.
        return this.cyclicFieldIssuesCache.get(type, () => ({
            ...this.computeFieldIssues(type, new Set()), isString8: this.resolvesToString8(type)
        }));
    }

    private fieldDependencies(type: ast.Type): ast.Type[] {
        if (ast.isArrayType(type)) return type.itemType?.ref ? [type.itemType.ref] : [];
        if (!ast.isStructure(type)) return [];
        const base = ast.isClass(type) ? type.base?.ref : undefined;
        const dependencies: ast.Type[] = ast.isStructure(base) ? [base] : [];
        for (const field of type.elements.filter(ast.isField)) {
            if (!this.attrHelper.isStatic(field) && field.type?.ref) dependencies.push(field.type.ref);
        }
        return dependencies;
    }

    private summarizeFields(type: ast.Type): FieldSummary {
        if (ast.isArrayType(type)) {
            return type.itemType?.ref ? this.fieldIssuesCache.get(type.itemType.ref)! : { isString8: false };
        }
        if (!ast.isStructure(type)) return { isString8: XsmpUtils.isString8(type) };
        const base = ast.isClass(type) ? type.base?.ref : undefined;
        const inherited = ast.isStructure(base) ? this.fieldIssuesCache.get(base) : undefined;
        let nonValueTypeField = inherited?.nonValueTypeField;
        let string8Field = inherited?.string8Field;
        for (const field of type.elements.filter(ast.isField)) {
            const fieldType = field.type?.ref;
            if (!fieldType || this.attrHelper.isStatic(field)) continue;
            if (!ast.isValueType(fieldType)) {
                nonValueTypeField ??= field;
            } else {
                const nested = this.fieldIssuesCache.get(fieldType)!;
                if (nested.isString8) string8Field ??= field;
                else {
                    nonValueTypeField ??= nested.nonValueTypeField;
                    string8Field ??= nested.string8Field;
                }
            }
            if (nonValueTypeField && string8Field) break;
        }
        return { isString8: false, nonValueTypeField, string8Field };
    }

    /** For an existing parent → child edge, an acyclic child graph cannot reach the parent. */
    private isRecursiveTypeEdge(parent: ast.Type, other: ast.Type | undefined): boolean {
        if (!other) return false;
        if (parent === other) return true;
        return !cacheAcyclicGraph(other, this.acyclicTypesCache, type => this.fieldDependencies(type), () => true)
            && XsmpUtils.isRecursiveType(parent, other, field => !this.attrHelper.isStatic(field));
    }

    /**
     * Walks the transitive field graph of a struct/class (or array thereof) ONE time, finding both the
     * first directly non-ValueType field and the first directly (possibly array-wrapped) String8 field
     * in declaration order - the two facts checkField needs. A field's type can never be both (a
     * non-ValueType type is never a PrimitiveType, so never String8 either), so at most one of the two
     * branches below fires per field; whichever doesn't fire recurses into that field's own type looking
     * further, exactly like the field itself would if it were the root.
     *
     * `visited` is a plain, call-local cycle guard, uncached and never shared across separate
     * getFieldIssues(...) calls: struct/class graphs can be self- or mutually-recursive in an invalid
     * document (reported separately as "Recursive Field Type"), and revisiting a type already on the
     * current path safely contributes no further findings, since by construction a type is only added to
     * `visited` once its own field list has started being considered by an enclosing call already in
     * progress on this exact call chain.
     */
    private computeFieldIssues(type: ast.Type | undefined, visited: Set<ast.Type>): FieldIssues {
        if (!type || visited.has(type)) {
            return {};
        }
        visited.add(type);

        if (ast.isArrayType(type)) {
            return this.computeFieldIssues(type.itemType?.ref, visited);
        }

        if (!ast.isStructure(type)) {
            return {};
        }

        let nonValueTypeField: ast.Field | undefined;
        let string8Field: ast.Field | undefined;
        for (const field of this.getAllNonStaticFields(type)) {
            const fieldType = field.type?.ref;
            if (!fieldType) {
                continue;
            }
            if (!ast.isValueType(fieldType)) {
                nonValueTypeField ??= field;
            }
            else if (this.resolvesToString8(fieldType)) {
                string8Field ??= field;
            }
            else {
                const nested = this.computeFieldIssues(fieldType, visited);
                nonValueTypeField ??= nested.nonValueTypeField;
                string8Field ??= nested.string8Field;
            }
            if (nonValueTypeField && string8Field) {
                break;
            }
        }
        return { nonValueTypeField, string8Field };
    }

    /** Unwraps (possibly nested) ArrayType item types so an array of String8 is treated like a direct String8 usage. */
    private resolvesToString8(type: ast.Type | undefined, visited = new Set<ast.Type>()): boolean {
        if (!type || visited.has(type)) {
            return false;
        }
        if (ast.isArrayType(type)) {
            visited.add(type);
            return this.resolvesToString8(type.itemType?.ref, visited);
        }
        return XsmpUtils.isString8(type);
    }

    private getAllNonStaticFields(type: ast.Structure, visited = new Set<ast.Structure>()): ast.Field[] {
        if (visited.has(type)) {
            return [];
        }
        visited.add(type);

        const fields = ast.isClass(type) && ast.isStructure(type.base?.ref)
            ? this.getAllNonStaticFields(type.base.ref, visited)
            : [];

        fields.push(...type.elements.filter(ast.isField).filter(field => !this.attrHelper.isStatic(field)));
        return fields;
    }

    private getFieldRelatedInformation(field: ast.Field, label: string) {
        if (!field.$cstNode) {
            return undefined;
        }
        return [{
            location: Location.create(AstUtils.getDocument(field).uri.toString(), field.$cstNode.range),
            message: `${label} field ${XsmpUtils.fqn(field)}`
        }];
    }

    checkEnumeration(enumeration: ast.Enumeration, accept: ValidationAcceptor): void {
        this.checkModifier(enumeration, [ast.isVisibilityModifiers], accept);
        if (enumeration.literal.length === 0) {
            accept('error', 'An Enumeration shall contains at least one literal.', { node: enumeration, keyword: 'enum' });
        }

        const values = new Set<string | number | bigint | boolean | ast.EnumerationLiteral>(),
            literals = new Set<string>();
        for (const literal of enumeration.literal) {
            if (literal.name && literals.has(literal.name)) { accept('error', 'Duplicated literal name.', { node: literal, property: ast.EnumerationLiteral.name }); }
            else { literals.add(literal.name ?? ''); }

            const value = this.checkExpression(PTK.Int32, literal.value, accept);
            if (value !== undefined) {
                if (values.has(value)) {
                    accept('error', 'Enumeration Literal Values shall be unique within an Enumeration.', { node: literal, property: ast.EnumerationLiteral.value });
                }
                else {
                    values.add(value);
                }
            }
        }
    }
    private readonly integerTypes = new Set<PTK>([
        PTK.Int8, PTK.Int16, PTK.UInt8, PTK.UInt16, PTK.Int32, PTK.Int64, PTK.UInt32, PTK.UInt64
    ]);
    checkInteger(integer: ast.Integer, accept: ValidationAcceptor): void {
        this.checkModifier(integer, [ast.isVisibilityModifiers], accept);

        this.checkTypeReference(accept, integer, integer.primitiveType?.ref, ast.Integer.primitiveType);

        const kind = XsmpUtils.getPTK(integer);
        if (this.integerTypes.has(kind)) {
            const min = this.checkExpression(kind, integer.minimum, accept),
                max = this.checkExpression(kind, integer.maximum, accept);
            if (min !== undefined && max !== undefined && min > max) {
                accept('error', 'Minimum shall be less or equal than Maximum.', { node: integer, property: ast.Integer.minimum });
            }
            if (kind === PTK.UInt64 && (integer.maximum === undefined || (typeof max === 'bigint' && max > 0x7FFFFFFFFFFFFFFFn))) {
                accept('warning', 'The UInt64 upper bound exceeds Int64_MAX (9223372036854775807), the limit supported by SMP type registration.', {
                    node: integer,
                    property: integer.maximum ? ast.Integer.maximum : ast.Integer.name,
                });
            }
        }
        else {
            accept('error', 'Expecting an Integral Type.', { node: integer, property: ast.Integer.primitiveType });
        }

    }
    checkFloat(float: ast.Float, accept: ValidationAcceptor): void {
        this.checkModifier(float, [ast.isVisibilityModifiers], accept);

        this.checkTypeReference(accept, float, float.primitiveType?.ref, ast.Float.primitiveType);

        const kind = XsmpUtils.getPTK(float);
        if (isFloatingType(kind)) {
            const min = this.checkExpression(kind, float.minimum, accept),
                max = this.checkExpression(kind, float.maximum, accept);

            if (min !== undefined && max !== undefined) {
                if (min > max || (min === max && float.range !== '...')) {
                    accept('error', float.range !== '...' ? 'Minimum shall be less than Maximum.' : 'Minimum shall be less or equal than Maximum.',
                        { node: float, property: ast.Float.minimum });
                }
            }
        }
        else {
            accept('error', 'Expecting a Floating Point Type.', { node: float, property: ast.Float.primitiveType });
        }
    }

    checkType(type: ast.Type, accept: ValidationAcceptor): void {

        const uuid = this.docHelper.getUuid(type);
        if (uuid === undefined) {
            accept('error', 'Missing Type UUID.', {
                node: type, keyword: XsmpUtils.getKeywordForType(type),
                data: { code: IssueCodes.MissingUuid, actionRange: this.docHelper.getJSDoc(type)?.range ?? { start: type.$cstNode?.range.start, end: type.$cstNode?.range.start } }
            });
        }
        else if (XsmpUtils.isUUID(uuid.toString().trim())) {
            const duplicates = this.globalCache.get('uuids', () => this.computeUuidsForTypes()).get(uuid.toString().trim());
            if (duplicates.length > 1 && !isBuiltinLibrary(AstUtils.getDocument(type).uri)) {
                accept('error', 'Duplicated UUID.', {
                    node: type,
                    range: uuid.range,
                    data: diagnosticData(IssueCodes.DuplicatedUuid),
                    relatedInformation: duplicates.filter(d => d.node !== type).map(d => ({ location: Location.create(d.documentUri.toString(), d.nameSegment!.range), message: d.name }))
                });
            }
        }
        else {
            accept('error', 'The UUID is invalid.', { node: type, range: uuid.range, data: diagnosticData(IssueCodes.InvalidUuid) });
        }
        const duplicates = this.getDuplicatedName(type);
        if (duplicates.length > 1) {
            accept('error', 'Duplicated Type name.', {
                node: type,
                property: ast.Type.name,
                data: diagnosticData(IssueCodes.DuplicatedTypeName),
                relatedInformation: duplicates.filter(d => d.node !== type).map(d => ({ location: Location.create(d.documentUri.toString(), d.nameSegment!.range), message: d.name }))
            });
        }
    }

    checkAssociation(association: ast.Association, accept: ValidationAcceptor): void {
        this.checkTypeReference(accept, association, association.type?.ref, ast.Association.type);
    }

    checkContainer(container: ast.Container, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, container, container.type?.ref, ast.Container.type) &&
            this.checkTypeReference(accept, container, container.defaultComponent?.ref, ast.Container.defaultComponent) &&
            !XsmpUtils.isBaseOfReferenceType(container.type.ref as ast.ReferenceType, container.defaultComponent.ref)) {
            accept('error', `The default Component shall be a sub type of ${XsmpUtils.fqn(container.type.ref)}`,
                { node: container, property: ast.Container.defaultComponent });
        }
    }

    checkNamedElementWithMultiplicity(element: ast.NamedElementWithMultiplicity, accept: ValidationAcceptor): void {
        const lower = this.checkExpression(PTK.Int64, element.multiplicity?.lower, accept);
        if (typeof lower === 'bigint' && lower < 0) {
            accept('error', 'Lower bound shall be a positive number or 0.', { node: element.multiplicity!, property: ast.Multiplicity.lower });
        }

        const upper = this.checkExpression(PTK.Int64, element.multiplicity?.upper, accept);
        if (typeof upper === 'bigint' && upper !== BigInt(-1) && typeof lower === 'bigint' && upper < lower) {
            accept('error', 'Lower bound shall be less or equal to the upper bound, if present.\nUpper bound shall be -1 or larger or equal to the lower bound.',
                { node: element.multiplicity!, property: ast.Multiplicity.lower });
        }
    }

    checkModifier(element: ast.VisibilityElement, checks: Array<(item: unknown) => boolean>, accept: ValidationAcceptor) {
        for (const check of checks) {
            let visited = false;
            for (const [index, modifier] of element.modifiers.entries()) {
                if (check(modifier)) {
                    if (visited) { accept('error', 'Illegal modifier.', { node: element, property: ast.VisibilityElement.modifiers, index, data: diagnosticData(IssueCodes.IllegalModifier) }); }
                    visited = true;
                }
            }
        }

        for (const [index, modifier] of element.modifiers.entries()) {
            if (!checks.some(check => check(modifier))) { accept('error', 'Invalid modifier.', { node: element, property: ast.VisibilityElement.modifiers, index, data: diagnosticData(IssueCodes.InvalidModifier) }); }
        }
    }

    checkDuplicatedMember(members: MultiMap<string, ast.NamedElement>, member: ast.NamedElement, accept: ValidationAcceptor) {
        if (member.name) {
            const duplicates = members.get(member.name);
            if (duplicates.length > 0) {
                if (ast.isOperation(member)) {
                    const sig = this.attrHelper.getSignature(member, false);
                    const isStatic = this.attrHelper.isStatic(member);
                    const isConst = this.attrHelper.isConst(member);
                    const duplicatedOp = duplicates.filter(d => !ast.isOperation(d) || (member.$container === d.$container
                        && sig === this.attrHelper.getSignature(d, false)
                        && (isStatic || this.attrHelper.isStatic(d) || isConst === this.attrHelper.isConst(d))));
                    if (duplicatedOp.length > 0) {
                        accept('error', 'Duplicated identifier.', {
                            node: member,
                            property: ast.NamedElement.name,
                            relatedInformation: duplicatedOp.filter(d => d.$cstNode !== undefined).map(d => ({ location: Location.create(AstUtils.getDocument(d).uri.toString(), d.$cstNode!.range), message: XsmpUtils.fqn(d) }))
                        });
                    }
                }
                else if (!(ast.isConstant(member) || ast.isProperty(member)) || duplicates.some(d => d.$container === member.$container)) {
                    accept('error', 'Duplicated identifier.', {
                        node: member,
                        property: ast.NamedElement.name,
                        relatedInformation: duplicates.filter(d => d.$cstNode !== undefined).map(d => ({ location: Location.create(AstUtils.getDocument(d).uri.toString(), d.$cstNode!.range), message: XsmpUtils.fqn(d) }))
                    });
                }

            }
            members.add(member.name, member);
        }
    }

    collectmembers(type: ast.Type | undefined, duplicates: MultiMap<string, ast.NamedElement>, visited: Set<ast.Type>) {
        if (!type || visited.has(type)) { return; }
        visited.add(type);

        if (ast.isInterface(type)) {
            type.elements.forEach(e => duplicates.add(e.name ?? '', e));
            for (const base of type.base) {
                this.collectmembers(base.ref, duplicates, visited);
            }
        }
        else if (ast.isComponent(type)) {
            type.elements.forEach(e => duplicates.add(e.name ?? '', e));
            this.collectmembers(type.base?.ref, duplicates, visited);
            for (const inter of type.interface) {
                this.collectmembers(inter.ref, duplicates, visited);
            }
        }
        else if (ast.isStructure(type)) {
            type.elements.forEach(e => duplicates.add(e.name ?? '', e));
            if (ast.isClass(type)) { this.collectmembers(type.base?.ref, duplicates, visited); }
        }
    }

    initDuplicatedMembers(type: ast.Type): MultiMap<string, ast.NamedElement> {
        const duplicates = new MultiMap<string, ast.NamedElement>(),
            visited = new Set<ast.Type>();
        visited.add(type);
        if (ast.isInterface(type)) {
            for (const base of type.base) {
                this.collectmembers(base.ref, duplicates, visited);
            }
        }
        else if (ast.isComponent(type)) {
            this.collectmembers(type.base?.ref, duplicates, visited);
            for (const inter of type.interface) {
                this.collectmembers(inter.ref, duplicates, visited);
            }
        }
        else if (ast.isClass(type)) { this.collectmembers(type.base?.ref, duplicates, visited); }

        return duplicates;
    }

    checkInterface(inter: ast.Interface, accept: ValidationAcceptor): void {
        this.checkModifier(inter, [ast.isVisibilityModifiers], accept);
        const visited = new Set<ast.Type>();
        for (const [index, base] of inter.base.entries()) {
            if (this.checkTypeReference(accept, inter, base.ref, ast.Interface.base, index)) {
                if (visited.has(base.ref)) { accept('error', 'Duplicated interface.', { node: inter, property: ast.Interface.base, index, data: diagnosticData(IssueCodes.DuplicatedInterfaceBase) }); }
                else {
                    visited.add(base.ref);
                    if (XsmpUtils.isBaseOfInterface(inter, base.ref)) { accept('error', 'Cyclic dependency detected.', { node: inter, property: ast.Interface.base, index, data: diagnosticData(IssueCodes.CyclicInterfaceBase) }); }
                }
            }
        }

        const duplicates = this.initDuplicatedMembers(inter);
        for (const element of inter.elements) {
            this.checkDuplicatedMember(duplicates, element, accept);

            switch (element.$type) {
                case ast.Constant.$type:
                case ast.Operation.$type:
                    this.checkModifier(element, [], accept);
                    break;
                case ast.Property.$type:
                    this.checkModifier(element, [ast.isAccessKind], accept);
                    break;
            }
        }
    }

    checkComponent(component: ast.Component, accept: ValidationAcceptor): void {

        this.checkModifier(component, [ast.isVisibilityModifiers, (elem) => elem === 'abstract'], accept);
        if (this.checkTypeReference(accept, component, component.base?.ref, ast.Component.base) && XsmpUtils.isBaseOfComponent(component, component.base.ref)) { accept('error', 'Cyclic dependency detected.', { node: component, property: ast.Component.base, data: diagnosticData(IssueCodes.CyclicComponentBase) }); }

        const visited = new Set<ast.Type | undefined>();
        for (const [index, inter] of component.interface.entries()) {
            if (this.checkTypeReference(accept, component, inter.ref, ast.Component.interface, index)) {
                if (visited.has(inter.ref)) { accept('error', 'Duplicated interface.', { node: component, property: ast.Component.interface, index, data: diagnosticData(IssueCodes.DuplicatedComponentInterface) }); }
                else { visited.add(inter.ref); }
            }
        }

        const duplicates = this.initDuplicatedMembers(component);
        for (const element of component.elements) {
            this.checkDuplicatedMember(duplicates, element, accept);

            switch (element.$type) {
                case ast.Constant.$type:
                case ast.Operation.$type:
                case ast.Association.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers], accept);
                    break;
                case ast.Field.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers, (elem) => elem === 'input', (elem) => elem === 'output', (elem) => elem === 'transient'], accept);
                    break;
                case ast.Property.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers, ast.isAccessKind], accept);
                    break;
            }
        }

        if (!component.modifiers.includes('abstract') &&
            component.elements.some(element => (ast.isOperation(element) || ast.isProperty(element)) && this.attrHelper.isAbstract(element))) { accept('warning', `The ${component.$type} shall be abstract.`, { node: component, keyword: component.$type === ast.Model.$type ? 'model' : 'service', data: diagnosticData(IssueCodes.MissingAbstract) }); }
    }

    checkStructure(structure: ast.Structure, accept: ValidationAcceptor): void {

        if (structure.$type !== ast.Structure.$type) { return; }
        this.checkModifier(structure, [ast.isVisibilityModifiers], accept);

        const duplicates = this.initDuplicatedMembers(structure);
        for (const element of structure.elements) {
            this.checkDuplicatedMember(duplicates, element, accept);

            switch (element.$type) {
                case ast.Constant.$type:
                    this.checkModifier(element, [], accept);
                    break;
                case ast.Field.$type:
                    this.checkModifier(element, [(elem) => elem === 'input', (elem) => elem === 'output', (elem) => elem === 'transient'], accept);
                    if (!this.attrHelper.isStatic(element) && this.isRecursiveTypeEdge(structure, element.type?.ref)) { accept('error', 'Recursive Field Type.', { node: element, property: ast.Field.type }); }
                    break;
            }
        }
    }

    checkClass(clazz: ast.Class, accept: ValidationAcceptor): void {
        this.checkModifier(clazz, [ast.isVisibilityModifiers, (elem) => elem === 'abstract'], accept);
        if (clazz.base && this.checkTypeReference(accept, clazz, clazz.base.ref, ast.Class.base) && XsmpUtils.isBaseOfClass(clazz, clazz.base.ref)) {
            accept('error', 'Cyclic dependency detected.', { node: clazz, property: ast.Class.base, data: diagnosticData(IssueCodes.CyclicClassBase) });
        }

        const duplicates = this.initDuplicatedMembers(clazz);
        for (const element of clazz.elements) {
            this.checkDuplicatedMember(duplicates, element, accept);

            switch (element.$type) {
                case ast.Constant.$type:
                case ast.Operation.$type:
                case ast.Association.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers], accept);
                    break;
                case ast.Field.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers, (elem) => elem === 'input', (elem) => elem === 'output', (elem) => elem === 'transient'], accept);
                    if (!this.attrHelper.isStatic(element) && this.isRecursiveTypeEdge(clazz, element.type?.ref)) {
                        accept('error', 'Recursive Field Type.', { node: element, property: ast.Field.type });
                    }
                    break;
                case ast.Property.$type:
                    this.checkModifier(element, [ast.isVisibilityModifiers, ast.isAccessKind], accept);
                    break;
            }
        }
        if (!clazz.modifiers.includes('abstract') &&
            clazz.elements.some(element => (ast.isOperation(element) || ast.isProperty(element)) && this.attrHelper.isAbstract(element))) {
            accept('warning', `The ${clazz.$type} shall be abstract.`, { node: clazz, keyword: clazz.$type === ast.Class.$type ? 'class' : 'exception', data: diagnosticData(IssueCodes.MissingAbstract) });
        }
    }

    checkEventType(eventType: ast.EventType, accept: ValidationAcceptor): void {
        this.checkModifier(eventType, [ast.isVisibilityModifiers], accept);
        this.checkTypeReference(accept, eventType, eventType.eventArgs?.ref, ast.EventType.eventArgs);
    }

    checkNativeType(nativeType: ast.NativeType, accept: ValidationAcceptor): void {
        this.checkModifier(nativeType, [ast.isVisibilityModifiers], accept);
        if (!this.docHelper.getNativeType(nativeType)) {
            accept('error', 'The javadoc \'@type\' tag shall be defined with the C++ type name.', { node: nativeType, property: ast.NativeType.name });
        }
    }

    checkEventSink(eventSink: ast.EventSink, accept: ValidationAcceptor): void {
        this.checkTypeReference(accept, eventSink, eventSink.type?.ref, ast.EventSink.type);
    }

    checkEventSource(eventSource: ast.EventSource, accept: ValidationAcceptor): void {
        this.checkTypeReference(accept, eventSource, eventSource.type?.ref, ast.EventSource.type);
    }
    checkString(string: ast.StringType, accept: ValidationAcceptor): void {
        this.checkModifier(string, [ast.isVisibilityModifiers], accept);
        const length = this.checkExpression(PTK.Int64, string.length, accept);
        if (length === undefined) { accept('error', 'Missing String length.', { node: string, keyword: XsmpUtils.getKeywordForType(string) }); }
        else if (length as bigint < 0) { accept('error', 'The String length shall be a positive number.', { node: string, property: ast.StringType.length }); }
    }

    checkArrayType(array: ast.ArrayType, accept: ValidationAcceptor): void {
        this.checkModifier(array, [ast.isVisibilityModifiers], accept);
        const size = this.checkExpression(PTK.Int64, array.size, accept);
        if (size === undefined) {
            accept('error', 'Missing Array size.', { node: array, keyword: XsmpUtils.getKeywordForType(array) });
        }
        else if (size as bigint < 0) {
            accept('error', 'The Array size shall be a positive number.', { node: array, property: ast.ArrayType.size });
        }

        if (this.checkTypeReference(accept, array, array.itemType?.ref, ast.ArrayType.itemType)) {
            const type = array.itemType.ref as ast.ValueType;

            if (this.isRecursiveTypeEdge(array, type)) {
                accept('error', 'Recursive Array Type.', { node: array, property: ast.ArrayType.itemType });
            }

            if (!ast.isSimpleType(type) && this.attrHelper.isSimpleArray(array)) {
                accept('error', 'An array annotated with \'@SimpleArray\' requires a SimpleType item type.', { node: array, property: ast.ArrayType.itemType, data: diagnosticData(IssueCodes.NonSimpleArray) });
            }
        }
    }

    checkAttributeType(attribute: ast.AttributeType, accept: ValidationAcceptor): void {
        this.checkModifier(attribute, [ast.isVisibilityModifiers], accept);
        if (this.checkTypeReference(accept, attribute, attribute.type?.ref, ast.AttributeType.type)) {
            if (attribute.default) {
                this.checkExpression(attribute.type.ref, attribute.default, accept);
            }

            const usages = this.docHelper.getUsages(attribute);

            if (!usages)
                return;
            const visited = new Set<string>();
            for (const usage of usages) {
                const str = usage.toString();
                if (!validUsages.has(str)) {
                    accept('warning', 'Invalid usage.', { node: attribute, range: usage.range, data: diagnosticData(IssueCodes.InvalidUsage) });
                }
                if (visited.has(str)) {
                    accept('warning', 'Duplicated usage.', { node: attribute, range: usage.range, data: diagnosticData(IssueCodes.DuplicatedUsage) });
                }
                visited.add(str);
            }
        }
    }

    checkEntryPoint(entryPoint: ast.EntryPoint, accept: ValidationAcceptor): void {
        entryPoint.input.forEach((f, i) => {
            if (this.checkFieldReference(accept, entryPoint, f.ref, ast.EntryPoint.input, i) && !XsmpUtils.isInput(f.ref)) { accept('error', 'Field is not an Input.', { node: entryPoint, property: ast.EntryPoint.input, index: i }); }
        });
        entryPoint.output.forEach((f, i) => {
            if (this.checkFieldReference(accept, entryPoint, f.ref, ast.EntryPoint.output, i) && !XsmpUtils.isOutput(f.ref)) { accept('error', 'Field is not an Output.', { node: entryPoint, property: ast.EntryPoint.output, index: i }); }
        });
    }
    checkService(service: ast.Service, accept: ValidationAcceptor): void {
        if (service.name) {
            const duplicates = this.globalCache.get('services', () => this.computeServiceNames()).get(service.name);

            if (duplicates.length > 1 && !isBuiltinLibrary(AstUtils.getDocument(service).uri)) {
                accept('error', 'Duplicated Service name.', {
                    node: service,
                    property: ast.Service.name,
                    relatedInformation: duplicates.filter(d => d.node !== service).map(d => ({ location: Location.create(d.documentUri.toString(), d.nameSegment!.range), message: d.name }))
                });
            }
        }
    }

    checkCatalogue(catalogue: ast.Catalogue, accept: ValidationAcceptor): void {
        const date = this.docHelper.getDate(catalogue);
        if (date && Number.isNaN(Date.parse(date.toString().trim()))) {
            accept('warning', 'Invalid date format (e.g: 1970-01-01T00:00:00Z).', { node: catalogue, range: date.range });
        }
        checkUniqueDocumentName(accept, this.indexManager, catalogue);
        if (catalogue.$document && !isBuiltinLibrary(catalogue.$document.uri) && !this.projectManager.getProject(catalogue.$document)) {
            accept('warning', 'This Catalogue is not contained in a project.', { node: catalogue, keyword: 'catalogue' });
        }
        if (catalogue.$document && !isBuiltinLibrary(catalogue.$document.uri)) {
            const visibleUris = this.projectManager.getVisibleUris(catalogue.$document);
            const cycleParticipants = this.catalogueCycleCache
                .get(visibleUris, () => this.computeCatalogueCycles(catalogue.$document!))
                .get(catalogue.$document.uri.toString());
            if (cycleParticipants && cycleParticipants.length > 0) {
                accept('error', 'Catalogues shall not have circular dependencies.', {
                    node: catalogue,
                    keyword: 'catalogue',
                    relatedInformation: cycleParticipants
                        .filter(participant => participant.nameSegment)
                        .map(participant => ({
                            location: Location.create(participant.documentUri.toString(), participant.nameSegment!.range),
                            message: participant.name,
                        })),
                });
            }
        }
    }

    checkProperty(property: ast.Property, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, property, property.type?.ref, ast.Property.type) &&
            this.checkFieldReference(accept, property, property.attachedField?.ref, ast.Property.attachedField) &&
            property.type.ref !== property.attachedField.ref.type?.ref) {
            accept('error', 'The Type of the AttachedField shall match the Type of the Property.', { node: property, property: ast.Property.attachedField });
        }

        const attachedField = property.attachedField?.ref;
        if (attachedField) {
            if (this.attrHelper.isByPointer(property)) {
                accept('error', 'ByPointer is not supported for a Property with an attached field.', { node: property, property: ast.Property.attachedField });
            }
            if (XsmpUtils.getAccessKind(property) !== 'writeOnly' && this.attrHelper.isByReference(property)
                && this.attrHelper.isConstGetter(property) && !this.attrHelper.isConst(property)
                && !this.attrHelper.isMutable(attachedField) && !this.attrHelper.isStatic(attachedField)) {
                accept('error', 'A const Property getter cannot return a non-const reference to a non-mutable, non-static attached field.', { node: property, property: ast.Property.attachedField });
            }
        }

        const getRaises = new Set<ast.Type | undefined>();
        for (const [index, exception] of property.getRaises.entries()) {
            if (this.checkTypeReference(accept, property, exception.ref, ast.Property.getRaises, index)) {
                if (getRaises.has(exception.ref)) {
                    accept('error', 'Duplicated exception.', {
                        node: property, property: ast.Property.getRaises, index, data: diagnosticData(IssueCodes.DuplicatedException)
                    });
                }
                else {
                    getRaises.add(exception.ref);
                }
            }
        }
        const setRaises = new Set<ast.Type | undefined>();
        for (const [index, exception] of property.setRaises.entries()) {
            if (this.checkTypeReference(accept, property, exception.ref, ast.Property.setRaises, index)) {
                if (setRaises.has(exception.ref)) {
                    accept('error', 'Duplicated exception.', {
                        node: property, property: ast.Property.setRaises, index, data: diagnosticData(IssueCodes.DuplicatedException)
                    });
                }
                else {
                    setRaises.add(exception.ref);
                }
            }
        }
        const isStatic = this.attrHelper.attribute(property, 'Attributes.Static');
        if (this.attrHelper.isAttributeTrue(isStatic)) {
            if (ast.isInterface(property.$container)) {
                accept('error', 'A Property of an Interface shall not be static.', { node: isStatic!, data: diagnosticData(IssueCodes.InvalidAttribute) });
            }

            const constGetter = this.attrHelper.attribute(property, 'Attributes.ConstGetter');
            if (XsmpUtils.getAccessKind(property) !== 'writeOnly' && this.attrHelper.isAttributeTrue(constGetter)) {
                accept('error', 'A static Property getter shall not be const.', { node: constGetter!, data: diagnosticData(IssueCodes.InvalidAttribute) });
            }

            const isVirtual = this.attrHelper.attribute(property, 'Attributes.Virtual');
            if (this.attrHelper.isAttributeTrue(isVirtual)) {
                accept('error', 'A Property shall not be both Static and Virtual.', { node: isVirtual!, data: diagnosticData(IssueCodes.InvalidAttribute) });
            }

            const isAbstract = this.attrHelper.attribute(property, 'Attributes.Abstract');
            if (this.attrHelper.isAttributeTrue(isAbstract)) {
                accept('error', 'A Property shall not be both Static and Abstract.', { node: isAbstract!, data: diagnosticData(IssueCodes.InvalidAttribute) });
            }

            if (property.attachedField?.ref && !this.attrHelper.isStatic(property.attachedField.ref)) {
                accept('error', 'A Property shall not be Static if the attached field is not Static.', { node: isStatic!, data: diagnosticData(IssueCodes.InvalidAttribute) });
            }
        }

        // An element shall not be both byPointer and ByReference
        const isByPointer = this.attrHelper.attribute(property, 'Attributes.ByPointer');
        if (this.attrHelper.isAttributeTrue(isByPointer) && this.attrHelper.isAttributeTrue(this.attrHelper.attribute(property, 'Attributes.ByReference'))) {
            accept('error', 'A Property shall not be both ByPointer and ByReference.', { node: isByPointer!, data: diagnosticData(IssueCodes.InvalidAttribute) });
        }
    }

    checkReference(reference: ast.Reference, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, reference, reference.interface?.ref, ast.Reference.interface)
            && this.getSmpStandard(reference) === 'ECSS_SMP_2020'
            && !ast.isInterface(reference.interface.ref)) {
            accept('error', 'A Reference in ECSS_SMP_2020 shall target an Interface.', {
                node: reference,
                property: ast.Reference.interface
            });
        }
    }

    checkValueReference(valueReference: ast.ValueReference, accept: ValidationAcceptor): void {
        this.checkModifier(valueReference, [ast.isVisibilityModifiers], accept);
        this.checkTypeReference(accept, valueReference, valueReference.type?.ref, ast.ValueReference.type);
    }

    protected getSmpStandard(node: AstNode): string {
        const document = AstUtils.getDocument(node);
        return this.projectManager.getProject(document)?.standard
            ?? (document.uri.path.includes('@ECSS_SMP_2025') ? 'ECSS_SMP_2025' : 'ECSS_SMP_2020');
    }

    checkOperation(operation: ast.Operation, accept: ValidationAcceptor): void {

        const raisedException = new Set<ast.Type | undefined>();
        for (const [index, exception] of operation.raisedException.entries()) {
            if (this.checkTypeReference(accept, operation, exception.ref, ast.Operation.raisedException, index)) {
                if (raisedException.has(exception.ref)) { accept('error', 'Duplicated exception.', { node: operation, property: ast.Operation.raisedException, index, data: diagnosticData(IssueCodes.DuplicatedException) }); }
                else { raisedException.add(exception.ref); }
            }
        }

        const isStatic = this.attrHelper.attribute(operation, 'Attributes.Static');
        if (this.attrHelper.isAttributeTrue(isStatic)) {
            if (ast.isInterface(operation.$container)) { accept('error', 'An Operation of an Interface shall not be static.', { node: isStatic!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }

            const isVirtual = this.attrHelper.attribute(operation, 'Attributes.Virtual');
            if (this.attrHelper.isAttributeTrue(isVirtual)) { accept('error', 'An Operation shall not be both Static and Virtual.', { node: isVirtual!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }

            const isAbstract = this.attrHelper.attribute(operation, 'Attributes.Abstract');
            if (this.attrHelper.isAttributeTrue(isAbstract)) { accept('error', 'An Operation shall not be both Static and Abstract.', { node: isAbstract!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }
        }

        const isConstructor = this.attrHelper.attribute(operation, 'Attributes.Constructor');
        if (this.attrHelper.isAttributeTrue(isConstructor)) {
            if (this.attrHelper.isAttributeTrue(isStatic)) { accept('error', 'A Constructor shall not be Static .', { node: isStatic!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }

            const isVirtual = this.attrHelper.attribute(operation, 'Attributes.Virtual');
            if (this.attrHelper.isAttributeTrue(isVirtual)) { accept('error', 'A Constructor shall not be Virtual.', { node: isVirtual!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }

            const isConst = this.attrHelper.attribute(operation, 'Attributes.Const');
            if (this.attrHelper.isAttributeTrue(isConst)) { accept('warning', 'Const attribute is ignored for a Constructor.', { node: isConst!, data: diagnosticData(IssueCodes.InvalidAttribute) }); }

            if (operation.returnParameter) { accept('error', 'A Constructors shall not have any return parameters.', { node: operation, property: ast.Operation.returnParameter }); }
        }

        const parameterNames = new Set<string>();
        if (operation.returnParameter?.name) { parameterNames.add(operation.returnParameter.name); }

        // Check that default value of parameters are provided
        let requireDefaultValue = false;
        for (const parameter of operation.parameter) {
            if (parameterNames.has(parameter.name ?? '')) { accept('error', 'Duplicated parameter name.', { node: parameter, property: ast.Parameter.name }); }
            else { parameterNames.add(parameter.name ?? ''); }

            if (parameter.default !== undefined) { requireDefaultValue = true; }
            else if (requireDefaultValue) { accept('error', 'The Parameter requires a default value.', { node: parameter, property: ast.Parameter.default, data: diagnosticData(IssueCodes.MissingValue) }); }
        }

    }
    checkParameter(parameter: ast.Parameter, accept: ValidationAcceptor): void {
        if (this.checkTypeReference(accept, parameter, parameter.type?.ref, ast.Parameter.type)) {
            const issue = getParameterDefaultIssue(parameter, this.attrHelper);
            if (issue) {
                accept('error', issue, { node: parameter, property: ast.Parameter.default });
            } else if (!this.attrHelper.isByPointer(parameter) && !ast.isValueReference(parameter.type.ref)) {
                this.checkExpression(parameter.type.ref, parameter.default, accept);
            }
        }

        const isByPointer = this.attrHelper.attribute(parameter, 'Attributes.ByPointer');
        if (this.attrHelper.isAttributeTrue(isByPointer) && this.attrHelper.isAttributeTrue(this.attrHelper.attribute(parameter, 'Attributes.ByReference'))) {
            accept('error', 'A Parameter shall not be both ByPointer and ByReference.', { node: isByPointer!, data: diagnosticData(IssueCodes.InvalidAttribute) });
        }
    }

    checkReturnParameter(parameter: ast.ReturnParameter, accept: ValidationAcceptor): void {
        this.checkTypeReference(accept, parameter, parameter.type?.ref, ast.ReturnParameter.type);

        const isByPointer = this.attrHelper.attribute(parameter, 'Attributes.ByPointer');
        if (this.attrHelper.isAttributeTrue(isByPointer) && this.attrHelper.isAttributeTrue(this.attrHelper.attribute(parameter, 'Attributes.ByReference'))) {
            accept('error', 'A Parameter shall not be both ByPointer and ByReference.', { node: isByPointer!, data: diagnosticData(IssueCodes.InvalidAttribute) });
        }
        this.checkAttributes(parameter, accept);
    }

    checkPrimitiveType(type: ast.PrimitiveType, accept: ValidationAcceptor): void {
        this.checkModifier(type, [ast.isVisibilityModifiers], accept);
        if (XsmpUtils.getPTK(type) === PTK.None) { accept('error', 'Unsupported Primitive Type.', { node: type, property: ast.PrimitiveType.name }); }
    }

    checkNamespace(namespace: ast.Namespace, accept: ValidationAcceptor): void {

        const duplicates = this.getDuplicatedName(namespace);
        if (duplicates.length > 1 && (duplicates.some(ast.isType) || duplicates.filter(e => e.type !== ast.Catalogue.$type && AstUtils.getDocument(namespace).uri === e.documentUri).length > 1)) {

            accept('error', 'Duplicated name.', {
                node: namespace,
                property: ast.Namespace.name,
                relatedInformation: duplicates.filter(d => d.node !== namespace && d.type !== ast.Catalogue.$type && AstUtils.getDocument(namespace).uri === d.documentUri).map(d => ({ location: Location.create(d.documentUri.toString(), d.nameSegment!.range), message: d.name }))
            });
        }

    }
}
