import { checkFieldConnection } from './field-connection-validator-utils.js';
import { AstUtils, type ValidationAcceptor, type ValidationChecks } from 'langium';
import * as ast from '../generated/ast-partial.js';
import type { XsmpasbServices } from '../xsmpasb-module.js';
import { checkNoParentTraversal, checkRelativePath, hasParentTraversal, isAbsolutePath, isValidExpandedPathIdentifier } from './instance-validator-utils.js';
import { checkName, checkUniqueDocumentName, cppReservedNames } from './name-validator-utils.js';
import type { XsmpInstancePathResolver } from '../references/xsmp-instance-path-resolver.js';
import type { TemplateBindings } from '../references/identifier-pattern-service.js';
import { PTK } from '../utils/primitive-type-kind.js';
import * as Solver from '../utils/solver.js';
import * as XsmpUtils from '../utils/xsmp-utils.js';
import { XsmpcfgValidator } from './xsmpcfg-validator.js';
import { checkInt32TemplateValue, checkTemplatedPathSegments, collectUsedTemplateParameterNames, createTemplateBindings, warnUnusedTemplateParameters } from './template-parameter-validator-utils.js';

export function registerXsmpasbValidationChecks(services: XsmpasbServices) {
    const registry = services.validation.ValidationRegistry;
    const validator = services.validation.XsmpasbValidator;
    const checks: ValidationChecks<ast.XsmpAstType> = {
        Assembly: validator.checkAssembly,
        ModelInstance: validator.checkModelInstance,
        AssemblyInstance: validator.checkAssemblyInstance,
        SubInstance: validator.checkSubInstance,
        StringParameter: validator.checkStringParameter,
        Int32Parameter: [validator.checkInt32Parameter, checkInt32TemplateValue],
        Int32Argument: checkInt32TemplateValue,
        AssemblyComponentConfiguration: validator.checkAssemblyComponentConfiguration,
        GlobalEventHandler: validator.checkGlobalEventHandler,
        FieldValue: validator.checkAssemblyFieldValue,
        EventLink: validator.checkEventLink,
        FieldLink: validator.checkFieldLink,
        InterfaceLink: validator.checkInterfaceLink,
        OperationCall: validator.checkOperationCall,
        PropertyValue: validator.checkPropertyValue,
        IntValue: validator.checkIntValue,
        DateTimeValue: validator.checkDateTimeValue,
        DurationValue: validator.checkDurationValue,
        FloatValue: validator.checkFloatValue,
    };
    registry.register(checks, validator, 'fast');
}

export class XsmpasbValidator extends XsmpcfgValidator {
    protected readonly instancePathResolver: XsmpInstancePathResolver;

    constructor(services: XsmpasbServices) {
        super(services);
        this.instancePathResolver = services.shared.InstancePathResolver;
    }

    checkAssembly(assembly: ast.Assembly, accept: ValidationAcceptor): void {
        checkName(accept, assembly, assembly.name, ast.Assembly.name);
        checkUniqueDocumentName(accept, this.indexManager, assembly);

        const seen = new Set<string>();
        for (const parameter of assembly.parameters) {
            if (parameter.name) {
                if (seen.has(parameter.name)) {
                    accept('error', 'Duplicated template argument name.', { node: parameter, property: ast.TemplateParameter.name });
                } else {
                    seen.add(parameter.name);
                }
            }
        }

        warnUnusedTemplateParameters(
            assembly.parameters,
            collectUsedTemplateParameterNames(assembly, this.identifierPatternService),
            accept
        );

        this.checkReferenceUpperBounds(assembly, accept);
    }

    checkModelInstance(model: ast.ModelInstance, accept: ValidationAcceptor): void {
        if (!this.identifierPatternService.hasTemplate(model.name)) {
            checkName(accept, model, model.name, ast.ModelInstance.name, { allowCppKeywords: false, cppKeywordSeverity: 'warning' });
        }
        this.checkTemplatedInstanceName(model.name, model, accept);
        this.checkModelInstanceImplementation(model, accept);

        const seen = new Set<string>();
        for (const subInstance of model.elements.filter(ast.isSubInstance)) {
            const instance = subInstance.instance;
            if (!instance) {
                continue;
            }
            const instanceName = instance.name;
            if (!instanceName) {
                continue;
            }
            if (seen.has(instanceName)) {
                accept('error', 'Child Model Instance and Assembly Instance names shall be unique at the same hierarchy level.', {
                    node: instance,
                    property: ast.NamedElement.name
                });
            } else {
                seen.add(instanceName);
            }
        }

        this.checkContainerUpperBounds(model, accept);
    }

    checkAssemblyInstance(instance: ast.AssemblyInstance, accept: ValidationAcceptor): void {
        if (!this.identifierPatternService.hasTemplate(instance.name)) {
            checkName(accept, instance, instance.name, ast.AssemblyInstance.name, { allowCppKeywords: false, cppKeywordSeverity: 'warning' });
        }
        this.checkTemplatedInstanceName(instance.name, instance, accept);
        this.checkInstantiatedChildNames(instance, accept);
        if (this.isRecursiveAssemblyInstance(instance)) {
            accept('error', 'Recursive Assembly instantiation is not allowed.', {
                node: instance,
                property: ast.AssemblyInstance.assembly,
            });
        }
    }

    private checkInstantiatedChildNames(instance: ast.AssemblyInstance, accept: ValidationAcceptor): void {
        const assembly = instance.assembly?.ref;
        if (!ast.isAssembly(assembly) || !assembly.model || instance.arguments.length === 0) {
            return;
        }
        const bindings = this.createTemplateBindings(assembly.parameters, instance.arguments);
        for (const child of AstUtils.streamAllContents(assembly.model)) {
            if ((!ast.isModelInstance(child) && !ast.isAssemblyInstance(child)) || !this.identifierPatternService.hasTemplate(child.name)) {
                continue;
            }
            const concreteName = this.identifierPatternService.substitute(child.name, bindings);
            if (concreteName !== undefined && cppReservedNames.has(concreteName)) {
                accept('warning', `The expanded child instance name '${concreteName}' shall not be an ISO/ANSI C++ keyword.`, {
                    node: instance,
                    property: ast.AssemblyInstance.arguments,
                });
            }
        }
    }

    private isRecursiveAssemblyInstance(instance: ast.AssemblyInstance): boolean {
        const containingAssembly = AstUtils.getContainerOfType(instance, ast.isAssembly);
        const referenced = ast.isAssembly(instance.assembly?.ref) ? instance.assembly.ref : undefined;
        if (!containingAssembly || !referenced) {
            return false;
        }
        // The instance is recursive if the referenced assembly can transitively reach the containing assembly.
        const visited = new Set<ast.Assembly>();
        const queue: ast.Assembly[] = [referenced];
        while (queue.length > 0) {
            const current = queue.shift()!;
            if (current === containingAssembly) {
                return true;
            }
            if (visited.has(current) || !current.model) {
                continue;
            }
            visited.add(current);
            for (const nested of AstUtils.streamAllContents(current.model).filter(ast.isAssemblyInstance)) {
                const next = ast.isAssembly(nested.assembly?.ref) ? nested.assembly.ref : undefined;
                if (next) {
                    queue.push(next);
                }
            }
        }
        return false;
    }

    checkSubInstance(subInstance: ast.SubInstance, accept: ValidationAcceptor): void {
        if (!subInstance.container || subInstance.container.unsafe) {
            return;
        }
        const container = this.instancePathResolver.getLocalNamedReferenceTarget(subInstance.container);
        if (!ast.isContainer(container)) {
            accept('error', 'The selected container shall resolve to a Container of the current Component.', {
                node: subInstance,
                property: ast.SubInstance.container
            });
            return;
        }
        const expectedType = container.type?.ref;
        const instanceType = subInstance.instance ? this.getSubInstanceComponent(subInstance.instance) : undefined;
        if (ast.isReferenceType(expectedType) && instanceType && !XsmpUtils.isBaseOfReferenceType(expectedType, instanceType)) {
            accept('error', 'The type of the sub-instance shall be compatible with the selected Container.', {
                node: subInstance,
                property: ast.SubInstance.container
            });
        }
    }

    checkStringParameter(parameter: ast.StringParameter, accept: ValidationAcceptor): void {
        checkName(accept, parameter, parameter.name, ast.TemplateParameter.name);
        if (AstUtils.getContainerOfType(parameter, ast.isAssembly) && parameter.value === undefined) {
            accept('error', 'A Template Argument shall have a Value feature.', { node: parameter, property: ast.StringParameter.value });
        }
    }

    checkInt32Parameter(parameter: ast.Int32Parameter, accept: ValidationAcceptor): void {
        checkName(accept, parameter, parameter.name, ast.TemplateParameter.name);
        if (AstUtils.getContainerOfType(parameter, ast.isAssembly) && parameter.value === undefined) {
            accept('error', 'A Template Argument shall have a Value feature.', { node: parameter, property: ast.Int32Parameter.value });
        }
    }

    checkAssemblyComponentConfiguration(configuration: ast.AssemblyComponentConfiguration, accept: ValidationAcceptor): void {
        if (!configuration.name || configuration.name.unsafe) {
            return;
        }
        if (!this.checkAssemblyPathTemplateParameters(configuration.name, accept)) {
            return;
        }
        checkNoParentTraversal(accept, configuration, configuration.name, ast.AssemblyComponentConfiguration.name);
        checkRelativePath(accept, configuration, configuration.name, ast.AssemblyComponentConfiguration.name, 'InstancePath');
        const resolution = this.instancePathResolver.getAssemblyComponentPathResolution(configuration.name);
        this.acceptPathError(resolution.invalidMessage, resolution.invalidNode, accept);
        if (resolution.active && !resolution.invalidMessage && !resolution.finalComponent) {
            accept('error', 'The configured instance shall resolve to a typed Component.', { node: configuration, property: ast.AssemblyComponentConfiguration.name });
        }
    }

    checkGlobalEventHandler(handler: ast.GlobalEventHandler, accept: ValidationAcceptor): void {
        if (!handler.entryPoint || handler.entryPoint.unsafe) {
            return;
        }
        const entryPoint = this.instancePathResolver.getLocalNamedReferenceTarget(handler.entryPoint);
        if (!ast.isEntryPoint(entryPoint)) {
            accept('error', 'The selected entry point shall resolve to an EntryPoint of the current Component.', {
                node: handler,
                property: ast.GlobalEventHandler.entryPoint
            });
        }
    }

    checkAssemblyFieldValue(fieldValue: ast.FieldValue, accept: ValidationAcceptor): void {
        if (!fieldValue.field || ast.isStructureValue(fieldValue.$container) || fieldValue.field.unsafe) {
            return;
        }
        if (!this.checkAssemblyPathTemplateParameters(fieldValue.field, accept)) {
            return;
        }
        checkNoParentTraversal(accept, fieldValue, fieldValue.field, ast.FieldValue.field);
        if (isAbsolutePath(fieldValue.field)) {
            accept('error', 'Field paths in an Assembly shall be relative to the current component instance.', {
                node: fieldValue,
                property: ast.FieldValue.field
            });
        }
        const resolution = this.instancePathResolver.getAssemblyFieldPathResolution(fieldValue.field);
        this.acceptPathError(resolution.invalidMessage, resolution.invalidNode, accept);
        if (resolution.active && !resolution.invalidMessage && resolution.finalType && fieldValue.value) {
            this.checkAssemblyValueAgainstType(fieldValue.value, resolution.finalType, accept);
        }
    }

    checkEventLink(link: ast.EventLink, accept: ValidationAcceptor): void {
        this.checkLinkPaths(link, accept);
    }

    checkFieldLink(link: ast.FieldLink, accept: ValidationAcceptor): void {
        this.checkLinkPaths(link, accept);
        checkFieldConnection(link.ownerPath, link.clientPath, path => this.instancePathResolver.getAssemblyLinkPathResolution(path), this.attrHelper, accept);
    }

    checkInterfaceLink(link: ast.InterfaceLink, accept: ValidationAcceptor): void {
        this.checkLinkPath(link, link.sourcePath, ast.InterfaceLink.sourcePath, undefined, accept);
        this.checkLinkPath(link, link.clientPath, ast.InterfaceLink.clientPath, undefined, accept);
        this.checkInterfaceSource(link, accept);
        if (link.backReference) {
            this.checkInterfaceReference(link.backReference, ast.InterfaceLink.backReference, 'Client', 'Owner', accept);
        }
    }

    checkOperationCall(call: ast.OperationCall, accept: ValidationAcceptor): void {
        const operationRef = call.operation;
        if (operationRef && !operationRef.unsafe) {
            const operation = this.instancePathResolver.getLocalNamedReferenceTarget(operationRef);
            if (!ast.isOperation(operation)) {
                accept('error', 'The selected operation shall resolve to an Operation of the current Component.', {
                    node: call,
                    property: ast.OperationCall.operation
                });
                return;
            }
            this.checkOperationParameters(call, operation, accept);
        }

        const seen = new Set<string>();
        for (let index = 0; index < call.parameters.length; index++) {
            const parameter = call.parameters[index];
            if (!parameter.parameter) {
                continue;
            }
            if (seen.has(parameter.parameter)) {
                accept('error', 'Duplicated parameter name.', { node: call, property: ast.OperationCall.parameters, index });
            } else {
                seen.add(parameter.parameter);
            }
        }
    }

    checkPropertyValue(property: ast.PropertyValue, accept: ValidationAcceptor): void {
        const propertyRef = property.property;
        if (!propertyRef || propertyRef.unsafe) {
            return;
        }
        const target = this.instancePathResolver.getLocalNamedReferenceTarget(propertyRef);
        if (!ast.isProperty(target)) {
            accept('error', 'The selected property shall resolve to a Property of the current Component.', {
                node: property,
                property: ast.PropertyValue.property
            });
            return;
        }
        if (XsmpUtils.getAccessKind(target) === 'readOnly') {
            accept('error', 'A PropertyValue shall target a writable Property.', {
                node: property,
                property: ast.PropertyValue.property
            });
        }
        if (target.type?.ref && property.value) {
            this.checkAssemblyValueAgainstType(property.value, target.type.ref, accept);
        }
    }

    private checkOperationParameters(call: ast.OperationCall, operation: ast.Operation, accept: ValidationAcceptor): void {
        const parameters = new Map(operation.parameter.filter((parameter): parameter is ast.Parameter & { name: string } => !!parameter.name).map(parameter => [parameter.name, parameter]));
        for (let index = 0; index < call.parameters.length; index++) {
            const parameter = call.parameters[index];
            if (!parameter.parameter) {
                continue;
            }
            const target = parameters.get(parameter.parameter);
            if (!target) {
                accept('error', `The parameter '${parameter.parameter}' shall resolve to a Parameter of operation ${operation.name}.`, {
                    node: call,
                    property: ast.OperationCall.parameters,
                    index
                });
                continue;
            }
            if (target.type?.ref && parameter.value) {
                this.checkAssemblyValueAgainstType(parameter.value, target.type.ref, accept);
            }
        }
    }

    private checkLinkPaths(link: ast.Link, accept: ValidationAcceptor): void {
        this.checkLinkPath(link, link.ownerPath, ast.Link.ownerPath, 'The Owner Path shall refer to the current Model Instance or one of its children.', accept);
        this.checkLinkPath(link, link.clientPath, ast.Link.clientPath, 'The Client Path shall refer to the current Model Instance or one of its children.', accept);
    }

    private checkContainerUpperBounds(model: ast.ModelInstance, accept: ValidationAcceptor): void {
        const counts = new Map<ast.Container, number>();
        for (const subInstance of model.elements.filter(ast.isSubInstance)) {
            if (!subInstance.container || subInstance.container.unsafe) {
                continue;
            }
            const container = this.instancePathResolver.getLocalNamedReferenceTarget(subInstance.container);
            if (!ast.isContainer(container)) {
                continue;
            }
            const count = (counts.get(container) ?? 0) + 1;
            counts.set(container, count);
            const upper = XsmpUtils.getUpper(container);
            if (upper !== undefined && upper >= BigInt(0) && BigInt(count) > upper) {
                accept('error', `The Container '${container.name ?? '<unknown>'}' shall not contain more than ${upper} sub-instance(s).`, {
                    node: subInstance,
                    property: ast.SubInstance.container
                });
            }
        }
    }

    private checkModelInstanceImplementation(model: ast.ModelInstance, accept: ValidationAcceptor): void {
        if (model.implementation || model.strImplementation !== undefined) {
            return;
        }
        const subInstance = ast.isSubInstance(model.$container) ? model.$container : undefined;
        if (!subInstance) {
            accept('error', 'A root Model Instance shall declare an implementation.', {
                node: model,
                property: ast.ModelInstance.name
            });
            return;
        }
        if (!subInstance.container || subInstance.container.unsafe) {
            return;
        }
        const container = this.instancePathResolver.getLocalNamedReferenceTarget(subInstance.container);
        if (!ast.isContainer(container)) {
            return;
        }
        if (ast.isComponent(container.defaultComponent?.ref)) {
            return;
        }
        accept('error', 'A sub-instance without an explicit implementation shall target a Container with a default component.', {
            node: model,
            property: ast.ModelInstance.name
        });
    }

    private checkReferenceUpperBounds(assembly: ast.Assembly, accept: ValidationAcceptor): void {
        const rootBindings = this.createTemplateBindings(assembly.parameters);
        const rootOccurrence = this.createAssemblyOccurrence(assembly, assembly.model, rootBindings, '/', new Set([assembly]));
        if (!rootOccurrence) {
            return;
        }

        const currentDocument = AstUtils.getDocument(assembly);
        const usages = new Map<string, ReferenceUsageBucket>();
        this.visitAssemblyOccurrences(rootOccurrence, rootOccurrence, occurrence => {
            for (const link of occurrence.model.elements.filter(ast.isInterfaceLink)) {
                this.collectSourceReferenceUsage(link, occurrence, rootOccurrence, usages);
                this.collectReferenceUsage(link, ast.InterfaceLink.backReference, link.clientPath, link.backReference, occurrence, rootOccurrence, usages);
            }
        });
        for (const usage of usages.values()) {
            if (usage.upper < BigInt(0) || BigInt(usage.usages.length) <= usage.upper) {
                continue;
            }
            for (const item of usage.usages.filter(candidate => AstUtils.getDocument(candidate.link) === currentDocument)) {
                accept('error', `The Reference '${usage.referenceName}' of instance '${usage.instancePath}' shall not be connected more than ${usage.upper} time(s).`, {
                    node: item.link,
                    property: item.property
                });
            }
        }
    }

    private checkInterfaceReference(
        reference: ast.LocalNamedReference,
        property: typeof ast.InterfaceLink.backReference,
        sourceSide: 'Owner' | 'Client',
        targetSide: 'Owner' | 'Client',
        accept: ValidationAcceptor,
    ): void {
        if (reference.unsafe) {
            return;
        }
        const link = AstUtils.getContainerOfType(reference, ast.isInterfaceLink);
        if (!link) {
            return;
        }
        const target = this.instancePathResolver.getLocalNamedReferenceTarget(reference);
        if (!ast.isReference(target)) {
            accept('error', `The selected reference shall resolve to a Reference of the ${sourceSide} Component.`, {
                node: link,
                property
            });
            return;
        }
        const expectedType = ast.isReferenceType(target.interface?.ref) ? target.interface.ref : undefined;
        const oppositeContext = this.instancePathResolver.getInterfaceLinkEndpointContext(link, 'owner');
        if (expectedType && oppositeContext.component && !XsmpUtils.isBaseOfReferenceType(expectedType, oppositeContext.component)) {
            accept('error', `The selected reference shall be compatible with the ${targetSide} Component.`, {
                node: link,
                property
            });
        }
    }

    private checkInterfaceSource(link: ast.InterfaceLink, accept: ValidationAcceptor): void {
        const sourcePath = link.sourcePath;
        if (!sourcePath || sourcePath.unsafe) {
            return;
        }
        const resolution = this.instancePathResolver.getInterfaceLinkSourceResolution(link);
        if (!resolution.active || resolution.invalidMessage || !ast.isReference(resolution.finalElement)) {
            return;
        }
        const expectedType = ast.isReferenceType(resolution.finalElement.interface?.ref) ? resolution.finalElement.interface.ref : undefined;
        const oppositeContext = this.instancePathResolver.getInterfaceLinkEndpointContext(link, 'client');
        if (expectedType && oppositeContext.component && !XsmpUtils.isBaseOfReferenceType(expectedType, oppositeContext.component)) {
            accept('error', 'The selected source reference shall be compatible with the Client Component.', {
                node: link,
                property: ast.InterfaceLink.sourcePath
            });
        }
    }

    private getSubInstanceComponent(instance: ast.ModelInstance | ast.AssemblyInstance): ast.Component | undefined {
        if (ast.isModelInstance(instance)) {
            return this.instancePathResolver.getModelInstanceComponent(instance);
        }
        const assembly = ast.isAssembly(instance.assembly?.ref) ? instance.assembly.ref : undefined;
        return assembly ? this.instancePathResolver.getModelInstanceComponent(assembly.model) : undefined;
    }

    private collectReferenceUsage(
        link: ast.InterfaceLink,
        property: typeof ast.InterfaceLink.backReference,
        path: ast.Path | undefined,
        reference: ast.LocalNamedReference | undefined,
        occurrence: AssemblyOccurrence,
        rootOccurrence: AssemblyOccurrence,
        usages: Map<string, ReferenceUsageBucket>,
    ): void {
        if (!path || !reference || reference.unsafe || path.unsafe) {
            return;
        }
        const targetOccurrence = this.resolveOccurrencePath(path, occurrence, rootOccurrence);
        if (!targetOccurrence?.component) {
            return;
        }
        const targetReference = this.resolveReferenceForComponent(reference, targetOccurrence.component);
        if (!targetReference) {
            return;
        }
        const upper = XsmpUtils.getUpper(targetReference);
        if (upper === undefined || upper < BigInt(0)) {
            return;
        }
        const key = `${targetOccurrence.absolutePath}::${targetReference.name ?? '<unknown>'}`;
        const usage = usages.get(key) ?? {
            upper,
            referenceName: targetReference.name ?? '<unknown>',
            instancePath: this.displayOccurrencePath(targetOccurrence),
            usages: [],
        };
        usage.usages.push({ link, property });
        usages.set(key, usage);
    }

    private collectSourceReferenceUsage(
        link: ast.InterfaceLink,
        occurrence: AssemblyOccurrence,
        rootOccurrence: AssemblyOccurrence,
        usages: Map<string, ReferenceUsageBucket>,
    ): void {
        if (!link.sourcePath || link.sourcePath.unsafe) {
            return;
        }
        const source = this.pathService.splitInterfaceLinkSourcePath(link.sourcePath);
        if (!source?.referenceSegment) {
            return;
        }
        const targetOccurrence = source.ownerPath
            ? this.resolveOccurrencePath(source.ownerPath, occurrence, rootOccurrence)
            : occurrence;
        if (!targetOccurrence?.component) {
            return;
        }
        const targetReference = this.instancePathResolver.resolveReferenceSegmentTarget(source.referenceSegment, targetOccurrence.component, targetOccurrence.bindings);
        if (!targetReference) {
            return;
        }
        const upper = XsmpUtils.getUpper(targetReference);
        if (upper === undefined || upper < BigInt(0)) {
            return;
        }
        const key = `${targetOccurrence.absolutePath}::${targetReference.name ?? '<unknown>'}`;
        const usage = usages.get(key) ?? {
            upper,
            referenceName: targetReference.name ?? '<unknown>',
            instancePath: this.displayOccurrencePath(targetOccurrence),
            usages: [],
        };
        usage.usages.push({ link, property: ast.InterfaceLink.sourcePath });
        usages.set(key, usage);
    }

    private checkLinkPath(
        link: ast.Link | ast.InterfaceLink,
        path: ast.Path | undefined,
        property: typeof ast.Link.ownerPath | typeof ast.Link.clientPath | typeof ast.InterfaceLink.sourcePath,
        absoluteMessage: string | undefined,
        accept: ValidationAcceptor,
    ): void {
        if (!path) {
            return;
        }
        if (path.unsafe) {
            return;
        }
        if (!this.checkAssemblyPathTemplateParameters(path, accept)) {
            return;
        }
        if (hasParentTraversal(path)) {
            if (property === ast.InterfaceLink.sourcePath && ast.isInterfaceLink(link)) {
                accept('error', 'Paths shall not contain \'..\'.', { node: link, property: ast.InterfaceLink.sourcePath });
            } else {
                const narrowedProperty = property === ast.Link.ownerPath ? ast.Link.ownerPath : ast.Link.clientPath;
                accept('error', 'Paths shall not contain \'..\'.', { node: link, property: narrowedProperty });
            }
        }
        const resolution = ast.isInterfaceLink(link) && property === ast.InterfaceLink.sourcePath
            ? this.instancePathResolver.getInterfaceLinkSourceResolution(link)
            : this.instancePathResolver.getAssemblyLinkPathResolution(path);
        this.acceptPathError(resolution.invalidMessage, resolution.invalidNode, accept);
        if (absoluteMessage && isAbsolutePath(path)) {
            if (property === ast.InterfaceLink.sourcePath && ast.isInterfaceLink(link)) {
                accept('error', absoluteMessage, { node: link, property: ast.InterfaceLink.sourcePath });
            } else {
                const narrowedProperty = property === ast.Link.ownerPath ? ast.Link.ownerPath : ast.Link.clientPath;
                accept('error', absoluteMessage, { node: link, property: narrowedProperty });
            }
        }
    }

    protected checkAssemblyValueAgainstType(value: ast.Value, type: ast.Type, accept: ValidationAcceptor): void {
        if (ast.isArrayType(type)) {
            this.checkAssemblyArrayValue(value, type, accept);
            return;
        }
        if (ast.isStructure(type)) {
            this.checkAssemblyStructureValue(value, type, accept);
            return;
        }

        switch (XsmpUtils.getPTK(type)) {
            case PTK.Bool:
                this.expectValueKind(value, ast.isBoolValue(value), type, accept);
                return;
            case PTK.Char8:
                this.expectValueKind(value, ast.isChar8Value(value), type, accept);
                return;
            case PTK.DateTime:
                this.expectValueKind(value, ast.isDateTimeValue(value), type, accept);
                return;
            case PTK.Duration:
                this.expectValueKind(value, ast.isDurationValue(value), type, accept);
                return;
            case PTK.Enum:
                this.expectValueKind(value, ast.isEnumerationValue(value), type, accept);
                return;
            case PTK.Float32:
                this.expectValueKind(value, ast.isFloat32Value(value) || ast.isFloatValue(value), type, accept);
                if (ast.isFloat32Value(value) || ast.isFloatValue(value)) {
                    this.checkFloatingValueRange(value, type, PTK.Float32, accept);
                }
                return;
            case PTK.Float64:
                this.expectValueKind(value, ast.isFloat64Value(value) || ast.isFloatValue(value), type, accept);
                if (ast.isFloat64Value(value) || ast.isFloatValue(value)) {
                    this.checkFloatingValueRange(value, type, PTK.Float64, accept);
                }
                return;
            case PTK.Int8:
                this.expectValueKind(value, ast.isInt8Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isInt8Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.Int8, accept);
                }
                return;
            case PTK.Int16:
                this.expectValueKind(value, ast.isInt16Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isInt16Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.Int16, accept);
                }
                return;
            case PTK.Int32:
                this.expectValueKind(value, ast.isInt32Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isInt32Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.Int32, accept);
                }
                return;
            case PTK.Int64:
                this.expectValueKind(value, ast.isInt64Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isInt64Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.Int64, accept);
                }
                return;
            case PTK.String8:
                this.expectValueKind(value, ast.isString8Value(value), type, accept);
                return;
            case PTK.UInt8:
                this.expectValueKind(value, ast.isUInt8Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isUInt8Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.UInt8, accept);
                }
                return;
            case PTK.UInt16:
                this.expectValueKind(value, ast.isUInt16Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isUInt16Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.UInt16, accept);
                }
                return;
            case PTK.UInt32:
                this.expectValueKind(value, ast.isUInt32Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isUInt32Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.UInt32, accept);
                }
                return;
            case PTK.UInt64:
                this.expectValueKind(value, ast.isUInt64Value(value) || ast.isIntValue(value), type, accept);
                if (ast.isUInt64Value(value) || ast.isIntValue(value)) {
                    this.checkIntegralValueRange(value, type, PTK.UInt64, accept);
                }
                return;
            default:
                return;
        }
    }

    protected checkAssemblyArrayValue(value: ast.Value, type: ast.ArrayType, accept: ValidationAcceptor): void {
        if (!ast.isArrayValue(value)) {
            this.expectValueKind(value, false, type, accept);
            return;
        }

        this.checkArrayStartIndex(value, type, accept);

        const maxSize = Solver.getValue(type.size)?.integralValue(PTK.Int64)?.getValue();
        const startIndex = value.startIndex === undefined ? BigInt(0) : BigInt(value.startIndex);
        const occupiedSize = BigInt(value.elements.length) + startIndex;
        if (maxSize !== undefined && occupiedSize > maxSize) {
            const message = startIndex === BigInt(0)
                ? `The array value shall not contain more than ${maxSize} item(s).`
                : `The array value shall not exceed ${maxSize} item(s) when StartIndex is applied.`;
            accept('error', message, { node: value });
        }

        if (!type.itemType?.ref) {
            return;
        }

        let size = value.elements.length;
        if (maxSize !== undefined) {
            size = Math.min(size, Number(maxSize));
        }
        for (let index = 0; index < size; index++) {
            this.checkAssemblyValueAgainstType(value.elements[index], type.itemType.ref, accept);
        }
    }

    protected checkAssemblyStructureValue(value: ast.Value, type: ast.Structure, accept: ValidationAcceptor): void {
        if (!ast.isStructureValue(value)) {
            this.expectValueKind(value, false, type, accept);
            return;
        }

        const fields = this.pathResolver.getFieldCandidatesForType(type);
        const usedFields = new Set<string>();
        const nextPositionalField = this.createNextUnusedFieldSelector(fields, usedFields);

        for (const element of value.elements) {
            if (ast.isFieldValue(element) && element.field) {
                const field = this.resolveStructureFieldByPath(type, element.field);
                if (!field) {
                    if (!element.field.unsafe) {
                        accept('error', `The structure field path '${this.pathService.stringifyPath(element.field)}' does not exist on type ${XsmpUtils.fqn(type)}.`, { node: element, property: ast.FieldValue.field });
                    }
                    continue;
                }
                if (field.name) {
                    usedFields.add(field.name);
                }
                if (!element.field.unsafe && field.type?.ref && element.value) {
                    this.checkAssemblyValueAgainstType(element.value, field.type.ref, accept);
                }
                continue;
            }

            const field = nextPositionalField();
            if (!field) {
                accept('error', `The structure value shall not contain more values than the fields of ${XsmpUtils.fqn(type)}.`, { node: element });
                continue;
            }
            if (field.name) {
                usedFields.add(field.name);
            }
            if (field.type?.ref) {
                this.checkAssemblyValueAgainstType(element, field.type.ref, accept);
            }
        }
    }

    protected resolveStructureFieldByPath(type: ast.Structure, path: ast.Path): ast.Field | undefined {
        if (path.absolute) {
            return undefined;
        }

        const segments: Array<ast.PathElement | ast.PathSegment> = [];
        if (path.head) {
            segments.push(path.head);
        }
        segments.push(...path.elements);
        if (segments.length === 0) {
            return undefined;
        }

        const first = segments[0];
        if (ast.isPathIndex(first) || ast.isPathParentSegment(first) || ast.isPathSelfSegment(first) || (ast.isPathMember(first) && first.separator === '/')) {
            return undefined;
        }

        const firstSegment = ast.isPathMember(first) ? first.segment : first;
        if (!ast.isPathNamedSegment(firstSegment)) {
            return undefined;
        }

        let field = this.resolveNamedStructureField(type, firstSegment);
        if (!field) {
            return undefined;
        }

        let currentType: ast.Type | undefined = field.type?.ref;
        for (let index = 1; index < segments.length; index++) {
            const segment = segments[index];
            if (ast.isPathIndex(segment)) {
                if (!currentType || !ast.isArrayType(currentType)) {
                    return undefined;
                }
                currentType = currentType.itemType?.ref;
                continue;
            }
            if (!ast.isPathMember(segment) || segment.separator !== '.' || ast.isPathParentSegment(segment.segment) || ast.isPathSelfSegment(segment.segment)) {
                return undefined;
            }
            if (!ast.isStructure(currentType) || !ast.isPathNamedSegment(segment.segment)) {
                return undefined;
            }
            field = this.resolveNamedStructureField(currentType, segment.segment);
            if (!field) {
                return undefined;
            }
            currentType = field.type?.ref;
        }

        return field;
    }

    protected resolveNamedStructureField(type: ast.Structure, segment: ast.PathNamedSegment): ast.Field | undefined {
        const candidates = this.pathResolver.getFieldCandidatesForType(type);
        if (ast.isConcretePathNamedSegment(segment)) {
            const linked = segment.reference?.ref;
            if (linked && candidates.includes(linked as ast.Field)) {
                return linked as ast.Field;
            }
            const refText = segment.reference?.$refText;
            return refText ? candidates.find(candidate => candidate.name === refText) : undefined;
        }
        const matches = this.identifierPatternService.matchCandidates(segment, candidates, candidate => candidate.name ?? '', undefined).matches;
        return matches.length === 1 ? matches[0] : undefined;
    }

    protected override getExpectedTypeForValue(value: ast.Value): ast.Type | undefined {
        const container = value.$container;
        if (!container) {
            return undefined;
        }
        if (ast.isFieldValue(container) && container.value === value) {
            return this.getExpectedTypeForAssemblyFieldValue(container);
        }
        if (ast.isPropertyValue(container) && container.value === value) {
            if (container.property?.unsafe) {
                return undefined;
            }
            const target = this.instancePathResolver.getLocalNamedReferenceTarget(container.property);
            return ast.isProperty(target) ? target.type?.ref : undefined;
        }
        if (ast.isParameterValue(container) && container.value === value) {
            return this.getExpectedTypeForOperationParameterValue(container);
        }
        if (ast.isArrayValue(container)) {
            const arrayType = this.getExpectedTypeForValue(container);
            return ast.isArrayType(arrayType) ? arrayType.itemType?.ref : undefined;
        }
        if (ast.isStructureValue(container)) {
            const structureType = this.getExpectedTypeForValue(container);
            return ast.isStructure(structureType)
                ? this.getPositionalAssemblyStructureFieldType(container, value, structureType)
                : undefined;
        }
        return undefined;
    }

    protected getExpectedTypeForAssemblyFieldValue(fieldValue: ast.FieldValue): ast.Type | undefined {
        if (!ast.isPath(fieldValue.field) || fieldValue.field.unsafe) {
            return undefined;
        }
        if (ast.isStructureValue(fieldValue.$container)) {
            const structureType = this.getExpectedTypeForValue(fieldValue.$container);
            const field = ast.isStructure(structureType)
                ? this.resolveStructureFieldByPath(structureType, fieldValue.field)
                : undefined;
            return field?.type?.ref;
        }
        const resolution = this.instancePathResolver.getAssemblyFieldPathResolution(fieldValue.field);
        if (!resolution.active || resolution.invalidMessage) {
            return undefined;
        }
        return resolution.finalType;
    }

    protected getExpectedTypeForOperationParameterValue(parameterValue: ast.ParameterValue): ast.Type | undefined {
        if (!parameterValue.parameter) {
            return undefined;
        }
        const call = AstUtils.getContainerOfType(parameterValue, ast.isOperationCall);
        if (!call || call.operation?.unsafe) {
            return undefined;
        }
        const target = this.instancePathResolver.getLocalNamedReferenceTarget(call.operation);
        if (!ast.isOperation(target)) {
            return undefined;
        }
        return target.parameter.find(parameter => parameter.name === parameterValue.parameter)?.type?.ref;
    }

    protected getPositionalAssemblyStructureFieldType(
        structureValue: ast.StructureValue,
        target: ast.Value,
        type: ast.Structure,
    ): ast.Type | undefined {
        const fields = this.pathResolver.getFieldCandidatesForType(type);
        const usedFields = new Set<string>();
        const nextPositionalField = this.createNextUnusedFieldSelector(fields, usedFields);

        for (const element of structureValue.elements) {
            if (ast.isFieldValue(element)) {
                const field = element.field ? this.resolveStructureFieldByPath(type, element.field) : undefined;
                if (field?.name && !usedFields.has(field.name)) {
                    usedFields.add(field.name);
                }
                continue;
            }

            const field = nextPositionalField();
            if (!field) {
                return undefined;
            }
            if (element === target) {
                return field.type?.ref;
            }
            if (field.name) {
                usedFields.add(field.name);
            }
        }

        return undefined;
    }

    protected checkTemplatedInstanceName(
        name: string | undefined,
        node: ast.ModelInstance | ast.AssemblyInstance,
        accept: ValidationAcceptor,
    ): void {
        const pattern = this.identifierPatternService.parseTextPattern(name);
        if (!pattern || !this.identifierPatternService.hasTemplate(pattern)) {
            return;
        }
        const assembly = AstUtils.getContainerOfType(node, ast.isAssembly);
        const parameters = new Map((assembly?.parameters ?? []).map(parameter => [parameter.name, parameter]));
        for (const part of pattern.parts) {
            if (part.kind !== 'template' || !part.parameterName) {
                continue;
            }
            if (!parameters.has(part.parameterName)) {
                accept('error', `The placeholder '{${part.parameterName}}' shall resolve to a Template Argument of the enclosing Assembly.`, {
                    node,
                    property: ast.NamedElement.name
                });
            }
        }

        const bindings = this.getAssemblyTemplateBindings(assembly);
        const concreteName = this.identifierPatternService.substitute(pattern, bindings);
        if (concreteName !== undefined && !isValidExpandedPathIdentifier(concreteName)) {
            accept('error', `The expanded name '${concreteName}' is not valid for SMP Level 2.`, {
                node,
                property: ast.NamedElement.name
            });
        }
        if (concreteName !== undefined && cppReservedNames.has(concreteName)) {
            accept('warning', `The expanded name '${concreteName}' shall not be an ISO/ANSI C++ keyword.`, {
                node,
                property: ast.NamedElement.name,
            });
        }
    }

    protected checkAssemblyPathTemplateParameters(path: ast.Path, accept: ValidationAcceptor): boolean {
        const assembly = AstUtils.getContainerOfType(path, ast.isAssembly);
        const available = new Set((assembly?.parameters ?? []).map(parameter => parameter.name));
        return checkTemplatedPathSegments(
            path,
            available,
            this.getAssemblyTemplateBindings(assembly),
            this.identifierPatternService,
            this.pathService,
            accept,
            templateName => `The placeholder '{${templateName}}' shall resolve to a Template Argument of the enclosing Assembly.`,
        );
    }

    protected getAssemblyTemplateBindings(assembly: ast.Assembly | undefined): Map<string, string> {
        return createTemplateBindings(assembly?.parameters ?? []);
    }

    private createAssemblyOccurrence(
        assembly: ast.Assembly,
        model: ast.ModelInstance | undefined,
        bindings: TemplateBindings | undefined,
        absolutePath: string,
        stack: Set<ast.Assembly>,
    ): AssemblyOccurrence | undefined {
        if (!model) {
            return undefined;
        }
        const component = this.instancePathResolver.getModelInstanceComponent(model);
        const children: AssemblyOccurrenceChild[] = [];
        for (const subInstance of model.elements.filter(ast.isSubInstance)) {
            const instance = subInstance.instance;
            if (!instance) {
                continue;
            }
            const concreteName = this.resolveConcreteInstanceName(instance.name, bindings);
            if (!concreteName) {
                continue;
            }
            const childPath = this.joinOccurrencePath(absolutePath, concreteName);
            if (ast.isModelInstance(instance)) {
                const childOccurrence = this.createAssemblyOccurrence(assembly, instance, bindings, childPath, stack);
                if (childOccurrence) {
                    children.push({ name: concreteName, occurrence: childOccurrence });
                }
                continue;
            }
            if (ast.isAssemblyInstance(instance)) {
                const childAssembly = ast.isAssembly(instance.assembly?.ref) ? instance.assembly.ref : undefined;
                if (!childAssembly || stack.has(childAssembly)) {
                    // Skip recursive assembly instantiation to avoid infinite recursion (reported by checkAssemblyInstance).
                    continue;
                }
                const childBindings = this.createTemplateBindings(childAssembly.parameters, instance.arguments);
                const childStack = new Set([...stack, childAssembly]);
                const childOccurrence = this.createAssemblyOccurrence(childAssembly, childAssembly.model, childBindings, childPath, childStack);
                if (childOccurrence) {
                    children.push({ name: concreteName, occurrence: childOccurrence });
                }
            }
        }
        return { assembly, model, component, bindings, absolutePath, children };
    }

    private visitAssemblyOccurrences(
        occurrence: AssemblyOccurrence,
        rootOccurrence: AssemblyOccurrence,
        visit: (occurrence: AssemblyOccurrence, rootOccurrence: AssemblyOccurrence) => void,
    ): void {
        visit(occurrence, rootOccurrence);
        for (const child of occurrence.children) {
            this.visitAssemblyOccurrences(child.occurrence, rootOccurrence, visit);
        }
    }

    private resolveOccurrencePath(
        path: ast.Path,
        occurrence: AssemblyOccurrence,
        rootOccurrence: AssemblyOccurrence,
    ): AssemblyOccurrence | undefined {
        let current = path.absolute ? rootOccurrence : occurrence;
        const segments = this.pathService.getPathSegments(path);
        if (segments.length === 0) {
            return path.absolute ? current : undefined;
        }
        for (const segment of segments) {
            if (ast.isPathIndex(segment)) {
                return undefined;
            }
            const actualSegment = ast.isPathMember(segment) ? segment.segment : segment;
            if (ast.isPathSelfSegment(actualSegment)) {
                continue;
            }
            if (ast.isPathParentSegment(actualSegment) || !ast.isPathNamedSegment(actualSegment)) {
                return undefined;
            }
            const matches = current.children.filter(child =>
                this.identifierPatternService.matches(this.identifierPatternService.getSegmentPattern(actualSegment), child.name, current.bindings)
            );
            if (matches.length !== 1) {
                return undefined;
            }
            current = matches[0].occurrence;
        }
        return current;
    }

    private resolveReferenceForComponent(reference: ast.LocalNamedReference, component: ast.Component): ast.Reference | undefined {
        const referenceName = this.pathService.getLocalNamedReferenceText(reference);
        if (!referenceName) {
            return undefined;
        }
        return this.instancePathResolver.getComponentMembersByKind(component, ['reference'])
            .find((candidate): candidate is ast.Reference => ast.isReference(candidate) && candidate.name === referenceName);
    }

    private createTemplateBindings(
        parameters: readonly ast.TemplateParameter[],
        argumentsList: readonly ast.TemplateArgument[] = [],
    ): TemplateBindings | undefined {
        const bindings = new Map<string, string>();
        for (const parameter of parameters) {
            if (!parameter.name) {
                continue;
            }
            if (ast.isStringParameter(parameter) && parameter.value !== undefined) {
                bindings.set(parameter.name, this.stripStringQuotes(parameter.value));
            } else if (ast.isInt32Parameter(parameter) && parameter.value !== undefined) {
                bindings.set(parameter.name, parameter.value.toString());
            }
        }
        for (const argument of argumentsList) {
            const parameterName = argument.parameter?.ref?.name;
            if (!parameterName) {
                continue;
            }
            if (ast.isStringArgument(argument) && argument.value !== undefined) {
                bindings.set(parameterName, this.stripStringQuotes(argument.value));
            } else if (ast.isInt32Argument(argument) && argument.value !== undefined) {
                bindings.set(parameterName, argument.value.toString());
            }
        }
        return bindings.size > 0 ? bindings : undefined;
    }

    private resolveConcreteInstanceName(name: string | undefined, bindings: TemplateBindings | undefined): string | undefined {
        return this.identifierPatternService.substitute(name, bindings) ?? name;
    }

    private joinOccurrencePath(parentPath: string, childName: string): string {
        return parentPath === '/' ? `/${childName}` : `${parentPath}/${childName}`;
    }

    private displayOccurrencePath(occurrence: AssemblyOccurrence): string {
        return occurrence.absolutePath === '/' ? '/' : occurrence.absolutePath;
    }

    private stripStringQuotes(text: string): string {
        return text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
    }

    protected override createNextUnusedFieldSelector(fields: readonly ast.Field[], usedFields: ReadonlySet<string>): () => ast.Field | undefined {
        let positionalIndex = 0;
        return (): ast.Field | undefined => {
            while (positionalIndex < fields.length) {
                const field = fields[positionalIndex++];
                if (field.name && !usedFields.has(field.name)) {
                    return field;
                }
            }
            return undefined;
        };
    }
}

interface AssemblyOccurrenceChild {
    name: string;
    occurrence: AssemblyOccurrence;
}

interface AssemblyOccurrence {
    assembly: ast.Assembly;
    model: ast.ModelInstance;
    component?: ast.Component;
    bindings?: TemplateBindings;
    absolutePath: string;
    children: AssemblyOccurrenceChild[];
}

interface ReferenceUsageBucket {
    upper: bigint;
    referenceName: string;
    instancePath: string;
    usages: Array<{
        link: ast.InterfaceLink;
        property: typeof ast.InterfaceLink.sourcePath | typeof ast.InterfaceLink.backReference;
    }>;
}
