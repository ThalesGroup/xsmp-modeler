import * as ast from '@xsmp/core/ast';
import type * as Catalogue from '@xsmp/core/smp/catalogue';
import type * as Elements from '@xsmp/core/smp/elements';
import type * as Types from '@xsmp/core/smp/types';
import type * as Package from '@xsmp/core/smp/package';
import type * as xlink from '@xsmp/core/smp/xlink';
import type * as Configuration from '@xsmp/core/smp/configuration';
import type * as LinkBase from '@xsmp/core/smp/linkbase';
import type * as Assembly from '@xsmp/core/smp/assembly';
import type * as Schedule from '@xsmp/core/smp/schedule';
import * as XsmpUtils from '@xsmp/core/utils';

import { type AstNode, type JSDocParagraph, type Reference, AstUtils, UriUtils, isReference } from 'langium';
import { isGeneratedBy, type GeneratedFiles, type GenerationContext, type GenerationPreparationContext, type XsmpGenerator, getCopyrightNotice } from '@xsmp/core/generator';
import { create } from 'xmlbuilder2';
import { getStandardBuiltinExportName, getXsmpVersion, isStandardBuiltinLibrary, type XsmpSharedServices } from '@xsmp/core';
import type { ProjectManager } from '@xsmp/core/workspace';
import type { XsmpPathService, XsmpcfgPathResolver, XsmpInstancePathResolver } from '@xsmp/core/references';

const Duration = XsmpUtils;
const Solver = XsmpUtils;
const { PTK, VisibilityKind } = XsmpUtils;
type FloatingPTK = XsmpUtils.FloatingPTK;
type IntegralPTK = XsmpUtils.IntegralPTK;
type DocumentationHelper = XsmpUtils.DocumentationHelper;
type AttributeHelper = XsmpUtils.AttributeHelper;

export class SmpGenerator implements XsmpGenerator {

    protected readonly docHelper: DocumentationHelper;
    protected readonly attrHelper: AttributeHelper;
    protected readonly pathService: XsmpPathService;
    protected readonly cfgPathResolver: XsmpcfgPathResolver;
    protected readonly instancePathResolver: XsmpInstancePathResolver;
    protected readonly projectManager: ProjectManager;
    protected readonly smdlGenFolder = 'smdl-gen';
    readonly id: string = 'smp';

    constructor(services: XsmpSharedServices) {
        this.pathService = services.PathService;
        this.cfgPathResolver = services.CfgPathResolver;
        this.instancePathResolver = services.InstancePathResolver;
        this.docHelper = services.DocumentationHelper;
        this.attrHelper = services.AttributeHelper;
        this.projectManager = services.workspace.ProjectManager;
    }
    prepare(context: GenerationPreparationContext): GeneratedFiles {
        return context.createFiles({
            smp: { directory: this.smdlGenFolder, writeMode: 'if-changed', cleanup: 'directory' },
        });
    }

    generate(node: AstNode, { files, acceptTask }: GenerationContext) {
        const notice = this.safeXmlComment(getCopyrightNotice(node.$document));
        switch (node.$type) {
            case ast.Catalogue.$type:
                acceptTask(() => this.generateCatalogue(node as ast.Catalogue, files, notice));
                acceptTask(() => this.generatePackage(node as ast.Catalogue, files, notice));
                break;
            case ast.Configuration.$type:
                acceptTask(() => this.generateConfiguration(node as ast.Configuration, files, notice));
                break;
            case ast.LinkBase.$type:
                acceptTask(() => this.generateLinkBase(node as ast.LinkBase, files, notice));
                break;
            case ast.Assembly.$type:
                acceptTask(() => this.generateAssembly(node as ast.Assembly, files, notice));
                break;
            case ast.Schedule.$type:
                acceptTask(() => this.generateSchedule(node as ast.Schedule, files, notice));
                break;
        }

    }

    protected getId(element: ast.NamedElement | ast.ReturnParameter): string {
        const explicitId = this.docHelper.getId(element);
        if (explicitId !== undefined) return explicitId;
        if (ast.isOperation(element)) {
            const parameters = element.parameter.map(parameter => {
                const pointer = this.attrHelper.isByPointer(parameter);
                const reference = this.attrHelper.isByReference(parameter);
                const type = parameter.type.ref ? XsmpUtils.fqn(parameter.type.ref) : parameter.type.$refText;
                // Hyphens cannot occur in type names, so mode markers cannot collide with names.
                return `-${type}${(pointer || reference) && this.attrHelper.isConst(parameter) ? '--const' : ''}${pointer ? '--ptr' : reference ? '--ref' : ''}`;
            }).join('');
            return `${XsmpUtils.fqn(element)}${parameters}${this.attrHelper.isConst(element) ? '--const-method' : ''}`;
        }
        return XsmpUtils.fqn(element);
    }

    protected convertNamedElement(element: ast.NamedElement): Elements.NamedElement {
        const id = this.getId(element);
        return {
            '@Id': id,
            '@Name': element.name,
            Description: this.docHelper.getDescription(element),
            Metadata: element.attributes.map(attribute => this.convertMetadata(attribute, id)),
        };
    }
    protected convertGeneratedNamedElement(id: string, name: string): Elements.NamedElement {
        return {
            '@Id': id,
            '@Name': name,
        };
    }
    protected convertMetadata(element: ast.Metadata, ownerId: string): Elements.Metadata {
        return this.convertAttribute(element as ast.Attribute, ownerId);
    }
    protected convertAttribute(element: ast.Attribute, ownerId: string): Types.Attribute {
        const attributeType = ast.isAttributeType(element.type.ref) ? element.type.ref : undefined;
        const valueType = attributeType?.type.ref;

        return {
            '@xsi:type': 'Types:Attribute',
            '@Id': `${ownerId}.${element.type.ref?.name}.${element.$containerIndex}`,
            '@Name': element.type.ref?.name ?? '',
            Type: this.convertXlink(element.type, element),
            Value: (() => {
                if (element.value) {
                    return this.convertTypedValue(valueType, element.value);
                }
                if (attributeType?.default) {
                    return this.convertTypedValue(valueType, attributeType.default);
                }
                return { '@xsi:type': 'Types:Value' } as Types.Value;
            })(),
        };
    }
    protected convertVisibilityKind(element: ast.VisibilityElement): Types.VisibilityKind | undefined {
        switch (XsmpUtils.getVisibility(element)) {
            case VisibilityKind.private: return 'private';
            case VisibilityKind.protected: return 'protected';
            case VisibilityKind.public: return 'public';
            default: return undefined;
        }
    }

    protected convertVisibilityElement(element: ast.VisibilityElement): Types.VisibilityElement {
        return {
            ...this.convertNamedElement(element),
            '@Visibility': this.convertVisibilityKind(element),
        };
    }

    protected convertNamespace(namespace: ast.Namespace): Catalogue.Namespace {
        return {
            ...this.convertNamedElement(namespace),
            Namespace: namespace.elements.filter(ast.isNamespace).map(element => this.convertNamespace(element)),
            Type: namespace.elements.filter(ast.isType).map(element => this.convertTypeDispatch(element)),
        };
    }

    protected convertTypeDispatch(type: ast.Type): Types.Type {

        switch (type.$type) {
            case ast.Structure.$type:
                return this.convertStructure(type as ast.Structure);
            case ast.Class.$type:
                return this.convertClass(type as ast.Class);
            case ast.Exception.$type:
                return this.convertException(type as ast.Exception);
            case ast.PrimitiveType.$type:
                return this.convertType(type, 'Types:PrimitiveType');
            case ast.ArrayType.$type:
                return this.convertArrayType(type as ast.ArrayType);
            case ast.AttributeType.$type:
                return this.convertAttributeType(type as ast.AttributeType);
            case ast.Enumeration.$type:
                return this.convertEnumeration(type as ast.Enumeration);
            case ast.EventType.$type:
                return this.convertEventType(type as ast.EventType);
            case ast.Float.$type:
                return this.convertFloat(type as ast.Float);
            case ast.Integer.$type:
                return this.convertInteger(type as ast.Integer);
            case ast.Service.$type:
            case ast.Model.$type:
                return this.convertComponent(type as ast.Component);
            case ast.Interface.$type:
                return this.convertInterface(type as ast.Interface);
            case ast.NativeType.$type:
                return this.convertNativeType(type as ast.NativeType);
            case ast.StringType.$type:
                return this.convertStringType(type as ast.StringType);
            case ast.ValueReference.$type:
                return this.convertValueReference(type as ast.ValueReference);
        }
        throw new Error(`Unsupported type ${type.$type}`);
    }

    protected convertType(type: ast.Type, typeName: string): Types.Type {

        return {
            '@xsi:type': typeName,
            ...this.convertVisibilityElement(type),
            '@Uuid': this.docHelper.getUuid(type)?.toString().trim() ?? '',
        };
    }
    protected convertValueReference(valueReference: ast.ValueReference): Types.ValueReference {

        return {
            ...this.convertType(valueReference, 'Types:ValueReference'),
            Type: this.convertXlink(valueReference.type, valueReference),
        };
    }
    protected convertStringType(string: ast.StringType): Types.String {

        return {
            ...this.convertType(string, 'Types:String'),
            '@Length': Solver.getValue(string.length)?.integralValue(PTK.Int64)?.getValue() ?? BigInt(0),
        };
    }

    protected convertNativeType(nativeType: ast.NativeType): Types.NativeType {

        return {
            ...this.convertType(nativeType, 'Types:NativeType'),
            Platform: [{
                '@Name': 'cpp',
                '@Type': this.docHelper.getNativeType(nativeType) ?? '',
                '@Namespace': this.docHelper.getNativeNamespace(nativeType),
                '@Location': this.docHelper.getNativeLocation(nativeType),
            }],
        };
    }
    protected convertInterface(inter: ast.Interface): Catalogue.Interface {

        return {
            ...this.convertType(inter, 'Catalogue:Interface'),
            Constant: inter.elements.filter(ast.isConstant).map(element => this.convertConstant(element)),
            Property: inter.elements.filter(ast.isProperty).map(element => this.convertProperty(element)),
            Operation: inter.elements.filter(ast.isOperation).map(element => this.convertOperation(element)),
            Base: inter.base.map(base => this.convertXlink(base, inter)),
        };
    }
    protected convertComponent(component: ast.Component): Catalogue.Component {

        return {
            ...this.convertType(component, `Catalogue:${component.$type}`),
            Constant: component.elements.filter(ast.isConstant).map(element => this.convertConstant(element)),
            Property: component.elements.filter(ast.isProperty).map(element => this.convertProperty(element)),
            Operation: component.elements.filter(ast.isOperation).map(element => this.convertOperation(element)),
            Base: component.base ? this.convertXlink(component.base, component) : undefined,
            Interface: component.interface.map(interf => this.convertXlink(interf, component)),
            EntryPoint: component.elements.filter(ast.isEntryPoint).map(element => this.convertEntryPoint(element)),
            EventSink: component.elements.filter(ast.isEventSink).map(element => this.convertEventSink(element)),
            EventSource: component.elements.filter(ast.isEventSource).map(element => this.convertEventSource(element)),
            Field: component.elements.filter(ast.isField).map(element => this.convertField(element)),
            Association: component.elements.filter(ast.isAssociation).map(element => this.convertAssociation(element)),
            Container: component.elements.filter(ast.isContainer).map(element => this.convertContainer(element)),
            Reference: component.elements.filter(ast.isReference).map(element => this.convertReference(element)),
        };
    }
    protected convertProperty(property: ast.Property): Types.Property {
        return {
            ...this.convertVisibilityElement(property),
            Type: this.convertXlink(property.type, property),
            AttachedField: property.attachedField ? this.convertXlink(property.attachedField, property) : undefined,
            GetRaises: property.getRaises.map(e => this.convertXlink(e, property)),
            SetRaises: property.setRaises.map(e => this.convertXlink(e, property)),
            '@Access': XsmpUtils.getAccessKind(property),
            '@Category': this.docHelper.getPropertyCategory(property),
        };
    }
    protected convertReference(reference: ast.Reference): Catalogue.Reference {
        const standard = this.getSmpStandard(reference);
        return {
            ...this.convertNamedElement(reference),
            Interface: standard === 'ECSS_SMP_2020' ? this.convertXlink(reference.interface, reference) : undefined,
            Type: standard === 'ECSS_SMP_2025' ? this.convertXlink(reference.interface, reference) : undefined,
            '@Lower': XsmpUtils.getLower(reference),
            '@Upper': XsmpUtils.getUpper(reference),
        };
    }

    protected convertEventSink(eventSink: ast.EventSink): Catalogue.EventSink {
        return {
            ...this.convertNamedElement(eventSink),
            Type: this.convertXlink(eventSink.type, eventSink),
        };
    }
    protected convertEventSource(eventSource: ast.EventSource): Catalogue.EventSource {
        return {
            ...this.convertNamedElement(eventSource),
            Type: this.convertXlink(eventSource.type, eventSource),
            '@Multicast': this.docHelper.isMulticast(eventSource) ? undefined : false,
        };
    }
    protected convertFloat(float: ast.Float): Types.Float {
        const range = float.range ? false : undefined;
        return {
            ...this.convertType(float, 'Types:Float'),
            PrimitiveType: float.primitiveType ? this.convertXlink(float.primitiveType, float) : undefined,
            '@Minimum': Solver.getValue(float.minimum)?.floatValue(XsmpUtils.getPTK(float) as FloatingPTK)?.getValue(),
            '@Maximum': Solver.getValue(float.maximum)?.floatValue(XsmpUtils.getPTK(float) as FloatingPTK)?.getValue(),
            '@MinInclusive': float.range === '...' || float.range === '..<' ? true : range,
            '@MaxInclusive': float.range === '...' || float.range === '<..' ? true : range,
            '@Unit': this.docHelper.getUnit(float),
        };
    }
    protected convertInteger(integer: ast.Integer): Types.Integer {

        return {
            ...this.convertType(integer, 'Types:Integer'),
            PrimitiveType: integer.primitiveType ? this.convertXlink(integer.primitiveType, integer) : undefined,
            '@Minimum': Solver.getValue(integer.minimum)?.integralValue(XsmpUtils.getPTK(integer) as IntegralPTK)?.getValue(),
            '@Maximum': Solver.getValue(integer.maximum)?.integralValue(XsmpUtils.getPTK(integer) as IntegralPTK)?.getValue(),
            '@Unit': this.docHelper.getUnit(integer),
        };
    }
    protected convertEventType(eventType: ast.EventType): Catalogue.EventType {

        return {
            ...this.convertType(eventType, 'Catalogue:EventType'),
            EventArgs: eventType.eventArgs ? this.convertXlink(eventType.eventArgs, eventType) : undefined,
        };
    }
    protected convertEnumeration(enumeration: ast.Enumeration): Types.Enumeration {

        return {
            ...this.convertType(enumeration, 'Types:Enumeration'),
            Literal: enumeration.literal.map(literal => this.convertEnumerationLiteral(literal)),
        };
    }
    protected convertEnumerationLiteral(literal: ast.EnumerationLiteral): Types.EnumerationLiteral {

        return {
            ...this.convertNamedElement(literal),
            '@Value': Solver.getValue(literal.value)?.integralValue(PTK.Int32)?.getValue() ?? BigInt(0),
        };
    }
    private toDateTime(expression: ast.Expression): string {
        const dateTime = Solver.getValue(expression)?.integralValue(PTK.DateTime)?.getValue() ?? BigInt(0);
        return XsmpUtils.serializeDateTime(dateTime);
    }
    private toDuration(expression: ast.Expression): string {
        const duration = Solver.getValue(expression)?.integralValue(PTK.Duration)?.getValue() ?? BigInt(0);
        return Duration.serialize(duration);
    }
    private toEnumerationValue(expression: ast.Expression): bigint | undefined {
        return Solver.getValue(Solver.getValue(expression)?.enumerationLiteral()?.getValue().value ?? expression)?.integralValue(PTK.Int32)?.getValue();
    }
    private toString8(expression: ast.Expression): string {
        return XsmpUtils.escape(Solver.getValue(expression)?.stringValue()?.getValue());
    }

    protected convertTypedValue(type: ast.Type | undefined, expression: ast.Expression): Types.Value {

        if (type) {
            switch (XsmpUtils.getPTK(type)) {
                case PTK.Bool: return { '@xsi:type': 'Types:BoolValue', '@Value': Solver.getValue(expression)?.boolValue()?.getValue() } as Types.BoolValue;
                case PTK.Char8: return { '@xsi:type': 'Types:Char8Value', '@Value': XsmpUtils.escape(Solver.getValue(expression)?.charValue()?.getValue()) } as Types.Char8Value;
                case PTK.Float32: return { '@xsi:type': 'Types:Float32Value', '@Value': Solver.getValue(expression)?.floatValue(PTK.Float32)?.getValue() } as Types.Float32Value;
                case PTK.Float64: return { '@xsi:type': 'Types:Float64Value', '@Value': Solver.getValue(expression)?.floatValue(PTK.Float64)?.getValue() } as Types.Float64Value;
                case PTK.Int8: return { '@xsi:type': 'Types:Int8Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.Int8)?.getValue() } as Types.Int8Value;
                case PTK.Int16: return { '@xsi:type': 'Types:Int16Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.Int16)?.getValue() } as Types.Int16Value;
                case PTK.Int32: return { '@xsi:type': 'Types:Int32Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.Int32)?.getValue() } as Types.Int32Value;
                case PTK.Int64: return { '@xsi:type': 'Types:Int64Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.Int64)?.getValue() } as Types.Int64Value;
                case PTK.UInt8: return { '@xsi:type': 'Types:UInt8Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.UInt8)?.getValue() } as Types.UInt8Value;
                case PTK.UInt16: return { '@xsi:type': 'Types:UInt16Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.UInt16)?.getValue() } as Types.UInt16Value;
                case PTK.UInt32: return { '@xsi:type': 'Types:UInt32Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.UInt32)?.getValue() } as Types.UInt32Value;
                case PTK.UInt64: return { '@xsi:type': 'Types:UInt64Value', '@Value': Solver.getValue(expression)?.integralValue(PTK.UInt64)?.getValue() } as Types.UInt64Value;
                case PTK.Enum: return { '@xsi:type': 'Types:EnumerationValue', '@Value': this.toEnumerationValue(expression), '@Literal': Solver.getValue(expression)?.enumerationLiteral()?.getValue().name } as Types.EnumerationValue;
                case PTK.DateTime: return { '@xsi:type': 'Types:DateTimeValue', '@Value': this.toDateTime(expression) } as Types.DateTimeValue;
                case PTK.Duration: return { '@xsi:type': 'Types:DurationValue', '@Value': this.toDuration(expression) } as Types.DurationValue;
                case PTK.String8: return { '@xsi:type': 'Types:String8Value', '@Value': this.toString8(expression) } as Types.String8Value;
                case PTK.None:
                    if (ast.isCollectionLiteral(expression)) {
                        if (ast.isArrayType(type)) {
                            return this.convertArrayValue(type, expression);
                        }
                        else if (ast.isStructure(type)) {
                            return this.convertStructureValue(type, expression);
                        }
                    }
            }
        }

        return { '@xsi:type': 'Types:Value' };
    }
    protected convertArrayValue(type: ast.ArrayType, expression: ast.CollectionLiteral): Types.Value {

        if (type.itemType.ref) {
            switch (XsmpUtils.getPTK(type.itemType.ref)) {
                case PTK.Bool: return { '@xsi:type': 'Types:BoolArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.boolValue()?.getValue() })) } as Types.BoolArrayValue;
                case PTK.Char8: return { '@xsi:type': 'Types:Char8ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': XsmpUtils.escape(Solver.getValue(e)?.charValue()?.getValue()) })) } as Types.Char8ArrayValue;
                case PTK.Float32: return { '@xsi:type': 'Types:Float32ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.floatValue(PTK.Float32)?.getValue() })) } as Types.Float32ArrayValue;
                case PTK.Float64: return { '@xsi:type': 'Types:Float64ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.floatValue(PTK.Float64)?.getValue() })) } as Types.Float64ArrayValue;
                case PTK.Int8: return { '@xsi:type': 'Types:Int8ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.Int8)?.getValue() })) } as Types.Int8ArrayValue;
                case PTK.Int16: return { '@xsi:type': 'Types:Int16ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.Int16)?.getValue() })) } as Types.Int16ArrayValue;
                case PTK.Int32: return { '@xsi:type': 'Types:Int32ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.Int32)?.getValue() })) } as Types.Int32ArrayValue;
                case PTK.Int64: return { '@xsi:type': 'Types:Int64ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.Int64)?.getValue() })) } as Types.Int64ArrayValue;
                case PTK.UInt8: return { '@xsi:type': 'Types:UInt8ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.UInt8)?.getValue() })) } as Types.UInt8ArrayValue;
                case PTK.UInt16: return { '@xsi:type': 'Types:UInt16ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.UInt16)?.getValue() })) } as Types.UInt16ArrayValue;
                case PTK.UInt32: return { '@xsi:type': 'Types:UInt32ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.UInt32)?.getValue() })) } as Types.UInt32ArrayValue;
                case PTK.UInt64: return { '@xsi:type': 'Types:UInt64ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': Solver.getValue(e)?.integralValue(PTK.UInt64)?.getValue() })) } as Types.UInt64ArrayValue;
                case PTK.Enum: return { '@xsi:type': 'Types:EnumerationArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': this.toEnumerationValue(e), '@Literal': Solver.getValue(expression)?.enumerationLiteral()?.getValue().name })) } as Types.EnumerationArrayValue;
                case PTK.DateTime: return { '@xsi:type': 'Types:DateTimeArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': this.toDateTime(e) })) } as Types.DateTimeArrayValue;
                case PTK.Duration: return { '@xsi:type': 'Types:DurationArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': this.toDuration(e) })) } as Types.DurationArrayValue;
                case PTK.String8: return { '@xsi:type': 'Types:String8ArrayValue', ItemValue: expression.elements.map(e => ({ '@Value': this.toString8(e) })) } as Types.String8ArrayValue;
            }
        }
        return { '@xsi:type': 'Types:ArrayValue', ItemValue: expression.elements.map(element => this.convertTypedValue(type.itemType.ref, element)) } as Types.ArrayValue;
    }

    protected getSimpleArrayValueXsiType(type: ast.Type | undefined): string | undefined {
        switch (XsmpUtils.getPTK(type)) {
            case PTK.Bool: return 'Types:BoolArrayValue';
            case PTK.Char8: return 'Types:Char8ArrayValue';
            case PTK.DateTime: return 'Types:DateTimeArrayValue';
            case PTK.Duration: return 'Types:DurationArrayValue';
            case PTK.Enum: return 'Types:EnumerationArrayValue';
            case PTK.Float32: return 'Types:Float32ArrayValue';
            case PTK.Float64: return 'Types:Float64ArrayValue';
            case PTK.Int8: return 'Types:Int8ArrayValue';
            case PTK.Int16: return 'Types:Int16ArrayValue';
            case PTK.Int32: return 'Types:Int32ArrayValue';
            case PTK.Int64: return 'Types:Int64ArrayValue';
            case PTK.String8: return 'Types:String8ArrayValue';
            case PTK.UInt8: return 'Types:UInt8ArrayValue';
            case PTK.UInt16: return 'Types:UInt16ArrayValue';
            case PTK.UInt32: return 'Types:UInt32ArrayValue';
            case PTK.UInt64: return 'Types:UInt64ArrayValue';
            case PTK.None:
            default:
                return undefined;
        }
    }

    protected convertRuntimeArrayValue(value: ast.ArrayValue, expectedType: ast.ArrayType | undefined): Types.Value {
        const itemType = expectedType?.itemType.ref;
        const itemValues = value.elements.map(element => this.convertValue(element, itemType));
        const startIndexValue = value.startIndex;
        const normalizedStartIndex = startIndexValue === undefined ? undefined : BigInt(startIndexValue);
        const hasStartIndex = normalizedStartIndex !== undefined && normalizedStartIndex !== BigInt(0);
        const startIndex = this.getSmpStandard(value) === 'ECSS_SMP_2025' && hasStartIndex ? normalizedStartIndex : undefined;
        const simpleArrayType = expectedType && this.attrHelper.isSimpleArray(expectedType)
            ? this.getSimpleArrayValueXsiType(itemType)
            : undefined;
        if (simpleArrayType) {
            return {
                '@xsi:type': simpleArrayType,
                StartIndex: startIndex,
                ItemValue: itemValues,
            } as Types.ArrayValue;
        }
        return {
            '@xsi:type': 'Types:ArrayValue',
            ItemValue: itemValues,
        } as Types.ArrayValue;
    }

    protected convertStructureValue(type: ast.Structure, expression: ast.CollectionLiteral): Types.StructureValue {
        const fields = this.attrHelper.getAllFields(type).toArray();
        return {
            '@xsi:type': 'Types:StructureValue',
            FieldValue: expression.elements.map((element, index) => {
                if (ast.isDesignatedInitializer(element)) {
                    return {
                        ...this.convertTypedValue(element.field.ref?.type.ref, element.expr),
                        '@Field': element.field.ref?.name ?? element.field.$refText,
                    };
                }
                return this.convertTypedValue(fields.at(index)?.type?.ref as ast.Type | undefined, element);
            }),
        };
    }

    protected convertAttributeType(attributeType: ast.AttributeType): Types.AttributeType {
        if (attributeType.default === undefined) {
            throw new Error(`Cannot export attribute type '${XsmpUtils.fqn(attributeType)}' to SMP without a default value.`);
        }
        return {
            ...this.convertType(attributeType, 'Types:AttributeType'),
            Type: this.convertXlink(attributeType.type, attributeType),
            Default: this.convertTypedValue(attributeType.type.ref, attributeType.default),
            '@AllowMultiple': this.docHelper.allowMultiple(attributeType),
            Usage: this.docHelper.getUsages(attributeType)?.map(t => t.toString()),
        };
    }
    protected convertArrayType(arrayType: ast.ArrayType): Types.Array {

        return {
            ...this.convertType(arrayType, 'Types:Array'),
            ItemType: this.convertXlink(arrayType.itemType, arrayType),
            '@Size': Solver.getValue(arrayType.size)?.integralValue(PTK.Int64)?.getValue() ?? BigInt(0),
        };
    }
    protected convertStructure(structure: ast.Structure): Types.Structure {

        return {
            ...this.convertType(structure, 'Types:Structure'),
            Constant: structure.elements.filter(ast.isConstant).map(element => this.convertConstant(element)),
            Field: structure.elements.filter(ast.isField).map(element => this.convertField(element)),
        };
    }
    protected convertClass(type: ast.Class): Types.Class {

        return {
            ...this.convertStructure(type),
            '@xsi:type': 'Types:Class',
            Base: type.base ? this.convertXlink(type.base, type) : undefined,
            Property: type.elements.filter(ast.isProperty).map(element => this.convertProperty(element)),
            Operation: type.elements.filter(ast.isOperation).map(element => this.convertOperation(element)),
            Association: type.elements.filter(ast.isAssociation).map(element => this.convertAssociation(element)),
            '@Abstract': XsmpUtils.isAbstractType(type) ? true : undefined,
        };
    }
    protected convertException(type: ast.Exception): Types.Exception {

        return {
            ...this.convertClass(type),
            '@xsi:type': 'Types:Exception',
        };
    }

    protected filename(document: AstNode | undefined): string | undefined {
        if (!document) {
            return undefined;
        }
        const documentUri = AstUtils.getDocument(document).uri;
        return getStandardBuiltinExportName(documentUri)
            ?? UriUtils.basename(documentUri).replace(/\.xsmp([a-z0-9]+)$/i, '.smp$1');
    }

    protected convertXlink(link: Reference<ast.NamedElement>, context: AstNode | undefined): xlink.Xlink {
        if (link.ref) {
            const refDoc = AstUtils.getDocument(link.ref);
            const doc = context ? AstUtils.getDocument(context) : undefined;

            let href = `#${this.getId(link.ref)}`;
            if (doc !== refDoc) {
                href = this.filename(link.ref) + href;
            }

            return { '@xlink:title': link.ref.name, '@xlink:href': href };

        }
        return { '@xlink:title': link.$refText, '@xlink:href': `#${link.$refText}` };

    }
    protected convertOperation(operation: ast.Operation): Types.Operation {
        const id = this.getId(operation);
        return {
            ...this.convertVisibilityElement(operation),
            '@Id': id,
            Parameter: operation.returnParameter ?
                operation.parameter.map(parameter => this.convertParameter(parameter, id)).concat(this.convertReturnParameter(operation.returnParameter, id)) :
                operation.parameter.map(parameter => this.convertParameter(parameter, id)),
            RaisedException: operation.raisedException.map(e => this.convertXlink(e, operation)),
        };
    }
    protected convertReturnParameter(parameter: ast.ReturnParameter, operationId: string): Types.Parameter {
        const id = this.docHelper.getId(parameter) ?? `${operationId}.${parameter.name ?? 'return'}`;
        return {
            '@Id': id,
            '@Name': parameter.name ?? 'return',
            Description: this.docHelper.getDescription(parameter),
            Metadata: parameter.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Type: this.convertXlink(parameter.type, parameter),
            '@Direction': 'return',
        };
    }
    protected convertParameter(parameter: ast.Parameter, operationId: string): Types.Parameter {
        const id = this.docHelper.getId(parameter) ?? `${operationId}.${parameter.name}`;
        return {
            '@Id': id,
            '@Name': parameter.name,
            Description: this.docHelper.getDescription(parameter),
            Metadata: parameter.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Type: this.convertXlink(parameter.type, parameter),
            Default: parameter.default ? this.convertTypedValue(parameter.type.ref, parameter.default) : undefined,
            '@Direction': parameter.direction,
        };
    }
    protected convertContainer(container: ast.Container): Catalogue.Container {
        return {
            ...this.convertNamedElement(container),
            Type: this.convertXlink(container.type, container),
            DefaultComponent: container.defaultComponent ? this.convertXlink(container.defaultComponent, container) : undefined,
            '@Lower': XsmpUtils.getLower(container),
            '@Upper': XsmpUtils.getUpper(container),
        };
    }
    protected convertEntryPoint(entryPoint: ast.EntryPoint): Catalogue.EntryPoint {
        return {
            ...this.convertNamedElement(entryPoint),
            Input: entryPoint.input.map(e => this.convertXlink(e, entryPoint)),
            Output: entryPoint.output.map(e => this.convertXlink(e, entryPoint)),
        };
    }
    protected convertAssociation(association: ast.Association): Types.Association {
        return {
            ...this.convertVisibilityElement(association),
            Type: this.convertXlink(association.type, association),
        };
    }

    protected convertConstant(constant: ast.Constant): Types.Constant {
        return {
            ...this.convertVisibilityElement(constant),
            Type: this.convertXlink(constant.type, constant),
            Value: this.convertTypedValue(constant.type.ref, constant.value),
        };
    }
    protected convertField(field: ast.Field): Types.Field {
        return {
            ...this.convertVisibilityElement(field),
            Type: this.convertXlink(field.type, field),
            Default: field.default ? this.convertTypedValue(field.type.ref, field.default) : undefined,
            '@State': XsmpUtils.isState(field) ? undefined : false,
            '@Input': XsmpUtils.isInput(field) ? true : undefined,
            '@Output': XsmpUtils.isOutput(field) ? true : undefined,

        };
    }

    private convertDate(date: JSDocParagraph | undefined): string | undefined {
        if (!date) {
            return undefined;
        }
        const value = Date.parse(date.toString().trim());
        if (Number.isNaN(value)) {
            return undefined;
        }
        return new Date(value).toISOString();
    }

    protected getSmpStandard(node: AstNode): string {
        const project = this.projectManager.getProject(AstUtils.getDocument(node));
        return project?.standard ?? 'ECSS_SMP_2020';
    }

    protected getL1Namespaces(node: AstNode): {
        elements: string;
        types: string;
        catalogue: string;
        package: string;
        configuration: string;
    } {
        if (this.getSmpStandard(node) === 'ECSS_SMP_2025') {
            return {
                elements: 'http://www.ecss.nl/smp/2025/Core/Elements',
                types: 'http://www.ecss.nl/smp/2025/Core/Types',
                catalogue: 'http://www.ecss.nl/smp/2025/Smdl/Catalogue',
                package: 'http://www.ecss.nl/smp/2025/Smdl/Package',
                configuration: 'http://www.ecss.nl/smp/2025/Smdl/Configuration',
            };
        }
        return {
            elements: 'http://www.ecss.nl/smp/2019/Core/Elements',
            types: 'http://www.ecss.nl/smp/2019/Core/Types',
            catalogue: 'http://www.ecss.nl/smp/2019/Smdl/Catalogue',
            package: 'http://www.ecss.nl/smp/2019/Smdl/Package',
            configuration: 'http://www.ecss.nl/smp/2019/Smdl/Configuration',
        };
    }

    protected async convertCatalogue(catalogue: ast.Catalogue): Promise<Catalogue.Catalogue> {
        const id = this.docHelper.getId(catalogue) ?? `_${XsmpUtils.fqn(catalogue)}`;
        const namespaces = this.getL1Namespaces(catalogue);

        return {
            '@xmlns:Elements': namespaces.elements,
            '@xmlns:Types': namespaces.types,
            '@xmlns:Catalogue': namespaces.catalogue,
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': catalogue.name,
            '@Title': this.docHelper.getTitle(catalogue),
            '@Date': this.convertDate(this.docHelper.getDate(catalogue)),
            '@Creator': this.docHelper.getCreator(catalogue),
            '@Version': this.docHelper.getVersion(catalogue),
            Description: this.docHelper.getDescription(catalogue),
            Metadata: catalogue.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Namespace: catalogue.elements.map(namespace => this.convertNamespace(namespace)),
        };
    }
    protected async convertPackage(catalogue: ast.Catalogue): Promise<Package.Package> {
        const id = this.docHelper.getId(catalogue) ?? `_${XsmpUtils.fqn(catalogue)}`,
            doc = AstUtils.getDocument(catalogue),
            namespaces = this.getL1Namespaces(catalogue),
            dependencies = [...new Set(doc.references.filter((e): e is Reference => isReference(e) && !!e.ref && !ast.isInterface(e.ref)).map(e => AstUtils.getDocument(e.ref!).parseResult.value).filter(ast.isCatalogue)
                .filter(e => e !== catalogue && !isStandardBuiltinLibrary(AstUtils.getDocument(e).uri)))].sort((l, r) => l.name.localeCompare(r.name));
        return {
            '@xmlns:Elements': namespaces.elements,
            '@xmlns:Types': namespaces.types,
            '@xmlns:Catalogue': namespaces.catalogue,
            '@xmlns:Package': namespaces.package,
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': catalogue.name,
            '@Title': this.docHelper.getTitle(catalogue),
            '@Date': this.convertDate(this.docHelper.getDate(catalogue)),
            '@Creator': this.docHelper.getCreator(catalogue),
            '@Version': this.docHelper.getVersion(catalogue),
            Description: this.docHelper.getDescription(catalogue),
            Metadata: catalogue.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Implementation: AstUtils.streamAllContents(catalogue).filter(ast.isType).filter(e => !ast.isInterface(e)).map(e =>
                this.convertXlink({ ref: e, $refText: e.name }, undefined)).toArray(),
            Dependency: dependencies.map(dependency => ({ '@xlink:title': dependency.name, '@xlink:href': `${UriUtils.basename(AstUtils.getDocument(dependency).uri).replace(/\.x?smpcat$/, '.smppkg')}#${this.docHelper.getId(dependency) ?? '_' + XsmpUtils.fqn(dependency)}` })),
        };
    }
    protected generatedBy(): string | undefined {
        if (isGeneratedBy())
            return `Generated By SmpTool-${getXsmpVersion()}`;
        return undefined;
    }
    public async doGenerateCatalogue(catalogue: ast.Catalogue, notice: string | undefined): Promise<string> {

        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'Catalogue:Catalogue': await this.convertCatalogue(catalogue),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);

        return doc.end({ prettyPrint: true });
    }

    private safeXmlComment(input: string | undefined): string | undefined {
        if (!input) return undefined;
        // an XML comment cannot contain a series of two hyphens (--) or end with a hyphen adjacent to the closing tag
        let safeComment = input.replaceAll(/-{2,}/g, match => '*'.repeat(match.length));
        if (safeComment.endsWith('-')) {
            safeComment += ' ';
        }
        return safeComment;
    }

    async generateConfiguration(configuration: ast.Configuration, files: GeneratedFiles, notice: string | undefined): Promise<void> {
        const fileName = UriUtils.basename(AstUtils.getDocument(configuration).uri).replace(/\.xsmpcfg$/, '.smpcfg');
        await files.write('smp', fileName, () => this.doGenerateConfiguration(configuration, notice));

    }
    async doGenerateConfiguration(configuration: ast.Configuration, notice: string | undefined): Promise<string> {
        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'Configuration:Configuration': this.convertConfiguration(configuration),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);
        return doc.end({ prettyPrint: true });
    }

    protected convertConfiguration(configuration: ast.Configuration): Configuration.Configuration {
        const id = this.docHelper.getId(configuration) ?? configuration.name;
        const namespaces = this.getL1Namespaces(configuration);
        return {
            '@xmlns:Elements': namespaces.elements,
            '@xmlns:Types': namespaces.types,
            '@xmlns:Configuration': namespaces.configuration,
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': configuration.name,
            '@Title': this.docHelper.getTitle(configuration),
            '@Date': this.convertDate(this.docHelper.getDate(configuration)),
            '@Creator': this.docHelper.getCreator(configuration),
            '@Version': this.docHelper.getVersion(configuration),
            Description: this.docHelper.getDescription(configuration),
            Metadata: configuration.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Include: configuration.elements.filter(ast.isConfigurationUsage).map(include => this.convertConfigurationUsage(include)),
            Component: configuration.elements.filter(ast.isComponentConfiguration).map(component => this.convertComponentConfiguration(component)),
        };
    }
    convertComponentConfiguration(component: ast.ComponentConfiguration): Configuration.ComponentConfiguration {
        return {
            '@Path': this.pathService.stringifyPath(component.name),
            Include: component.elements.filter(ast.isConfigurationUsage).map(include => this.convertConfigurationUsage(include)),
            Component: component.elements.filter(ast.isComponentConfiguration).map(child => this.convertComponentConfiguration(child)),
            FieldValue: component.elements.filter(ast.isFieldValue).map(value => this.convertValue(value)),
        };
    }

    protected getResolvedConfigurationFieldType(fieldValue: ast.FieldValue): ast.Type | undefined {
        if (!ast.isPath(fieldValue.field) || fieldValue.field.unsafe) {
            return undefined;
        }
        const resolution = this.cfgPathResolver.getFieldPathResolution(fieldValue.field);
        if (!resolution.active || resolution.invalidMessage) {
            return undefined;
        }
        return resolution.finalType as ast.Type | undefined;
    }

    protected getResolvedAssemblyFieldType(fieldValue: ast.FieldValue): ast.Type | undefined {
        if (!ast.isPath(fieldValue.field) || fieldValue.field.unsafe) {
            return undefined;
        }
        const resolution = this.instancePathResolver.getAssemblyFieldPathResolution(fieldValue.field);
        if (!resolution.active || resolution.invalidMessage) {
            return undefined;
        }
        return resolution.finalType as ast.Type | undefined;
    }

    protected getResolvedAssemblyPropertyType(propertyValue: ast.PropertyValue): ast.Type | undefined {
        if (propertyValue.property.unsafe) {
            return undefined;
        }
        const target = this.instancePathResolver.getLocalNamedReferenceTarget(propertyValue.property);
        return ast.isProperty(target) ? target.type.ref : undefined;
    }

    protected getResolvedSchedulePropertyType(propertyValue: ast.SetProperty): ast.Type | undefined {
        if (propertyValue.propertyPath.unsafe) {
            return undefined;
        }
        const resolution = this.instancePathResolver.getScheduleActivityPathResolution(propertyValue.propertyPath);
        if (!resolution.active || resolution.invalidMessage) {
            return undefined;
        }
        return resolution.finalType as ast.Type | undefined;
    }

    protected getResolvedOperationParameterType(parameterValue: ast.ParameterValue): ast.Type | undefined {
        if (!parameterValue.parameter) {
            return undefined;
        }

        const scheduleCall = AstUtils.getContainerOfType(parameterValue, ast.isCallOperation);
        if (scheduleCall) {
            if (scheduleCall.operationPath.unsafe) {
                return undefined;
            }
            const resolution = this.instancePathResolver.getScheduleActivityPathResolution(scheduleCall.operationPath);
            const operation = ast.isOperation(resolution.finalElement) ? resolution.finalElement : undefined;
            return operation?.parameter.find(parameter => parameter.name === parameterValue.parameter)?.type.ref;
        }

        const assemblyCall = AstUtils.getContainerOfType(parameterValue, ast.isOperationCall);
        if (!assemblyCall || assemblyCall.operation.unsafe) {
            return undefined;
        }
        const target = this.instancePathResolver.getLocalNamedReferenceTarget(assemblyCall.operation);
        const operation = ast.isOperation(target) ? target : undefined;
        return operation?.parameter.find(parameter => parameter.name === parameterValue.parameter)?.type.ref;
    }

    protected getResolvedFieldValueType(fieldValue: ast.FieldValue): ast.Type | undefined {
        if (ast.isStructureValue(fieldValue.$container)) {
            const structureType = this.getExpectedValueType(fieldValue.$container);
            return this.getStructureFieldPathType(structureType, fieldValue.field);
        }
        if (AstUtils.getContainerOfType(fieldValue, ast.isAssemblyComponentConfiguration)
            || AstUtils.getContainerOfType(fieldValue, ast.isModelInstance)) {
            return this.getResolvedAssemblyFieldType(fieldValue);
        }
        return this.getResolvedConfigurationFieldType(fieldValue);
    }

    protected getExpectedValueType(value: ast.Value): ast.Type | undefined {
        const container = value.$container;
        if (!container) {
            return undefined;
        }
        if (ast.isFieldValue(container) && container.value === value) {
            return this.getResolvedFieldValueType(container);
        }
        if (ast.isCfgStructureFieldValue(container) && container.value === value) {
            if (container.field.unsafe) {
                return undefined;
            }
            const structureType = ast.isStructureValue(container.$container)
                ? this.getExpectedValueType(container.$container)
                : undefined;
            return this.getCfgStructureFieldType(structureType, container.field);
        }
        if (ast.isPropertyValue(container) && container.value === value) {
            return this.getResolvedAssemblyPropertyType(container);
        }
        if (ast.isSetProperty(container) && container.value === value) {
            return this.getResolvedSchedulePropertyType(container);
        }
        if (ast.isParameterValue(container) && container.value === value) {
            return this.getResolvedOperationParameterType(container);
        }
        if (ast.isArrayValue(container)) {
            const arrayType = this.getExpectedValueType(container);
            return ast.isArrayType(arrayType) ? arrayType.itemType.ref : undefined;
        }
        if (ast.isStructureValue(container)) {
            const structureType = this.getExpectedValueType(container);
            return ast.isStructure(structureType)
                ? this.getPositionalStructureFieldType(container, value, structureType)
                : undefined;
        }
        return undefined;
    }

    protected getCfgStructureFieldTarget(type: ast.Type | undefined, fieldReference: ast.ConcretePathNamedSegment | undefined): ast.Field | undefined {
        if (!ast.isStructure(type)) {
            return undefined;
        }
        const candidate = this.cfgPathResolver.getStructureFieldTarget(type, fieldReference);
        return ast.isField(candidate) ? candidate : undefined;
    }

    protected getCfgStructureFieldType(type: ast.Type | undefined, fieldReference: ast.ConcretePathNamedSegment | undefined): ast.Type | undefined {
        return this.getCfgStructureFieldTarget(type, fieldReference)?.type.ref;
    }

    protected getCfgStructureFieldName(fieldReference: ast.ConcretePathNamedSegment | undefined): string | undefined {
        return this.pathService.getLocalNamedReferenceText(fieldReference) || undefined;
    }

    protected getStructureFieldPathType(type: ast.Type | undefined, path: ast.Path | undefined): ast.Type | undefined {
        if (!ast.isStructure(type) || !path || path.unsafe || path.absolute) {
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

        let field = this.getNamedStructureField(type, firstSegment);
        if (!field) {
            return undefined;
        }

        let currentType: ast.Type | undefined = field.type.ref;
        for (let index = 1; index < segments.length; index++) {
            const segment = segments[index];
            if (ast.isPathIndex(segment)) {
                if (!currentType || !ast.isArrayType(currentType)) {
                    return undefined;
                }
                currentType = currentType.itemType.ref;
                continue;
            }
            if (!ast.isPathMember(segment) || segment.separator !== '.' || ast.isPathParentSegment(segment.segment) || ast.isPathSelfSegment(segment.segment)) {
                return undefined;
            }
            if (!ast.isStructure(currentType) || !ast.isPathNamedSegment(segment.segment)) {
                return undefined;
            }
            field = this.getNamedStructureField(currentType, segment.segment);
            if (!field) {
                return undefined;
            }
            currentType = field.type.ref;
        }

        return currentType;
    }

    protected getNamedStructureField(type: ast.Structure, segment: ast.PathNamedSegment): ast.Field | undefined {
        if (ast.isConcretePathNamedSegment(segment)) {
            return this.getCfgStructureFieldTarget(type, segment);
        }
        const candidates = this.cfgPathResolver.getFieldCandidatesForType(type) as ast.Field[];
        const segmentText = this.pathService.getSegmentText(segment);
        return segmentText ? candidates.find(candidate => candidate.name === segmentText) : undefined;
    }

    protected getPositionalStructureFieldType(structureValue: ast.StructureValue, target: ast.Value, type: ast.Structure): ast.Type | undefined {
        const fields = this.cfgPathResolver.getFieldCandidatesForType(type) as ast.Field[];
        const usedFields = new Set<string>();
        const nextPositionalField = this.createNextUnusedFieldSelector(fields, usedFields);

        for (const element of structureValue.elements) {
            if (ast.isCfgStructureFieldValue(element)) {
                this.markFieldAsUsed(this.getCfgStructureFieldTarget(type, element.field), usedFields);
                continue;
            }
            if (ast.isFieldValue(element)) {
                const field = this.getStructureFieldPathType(type, element.field);
                if (element === target) {
                    return field;
                }
                if (!element.field) {
                    continue;
                }
                const firstSegment = this.pathService.getPathSegments(element.field)[0];
                const actualFirstSegment = ast.isPathMember(firstSegment) ? firstSegment.segment : firstSegment;
                this.markFieldAsUsed(ast.isPathNamedSegment(actualFirstSegment) ? this.getNamedStructureField(type, actualFirstSegment) : undefined, usedFields);
                continue;
            }

            const field = nextPositionalField();
            if (!field) {
                return undefined;
            }
            if (element === target) {
                return field.type.ref;
            }
            this.markFieldAsUsed(field, usedFields);
        }

        return undefined;
    }

    protected convertUnsuffixedIntValue(value: ast.IntValue, expectedType: ast.Type | undefined): Types.Value {
        switch (XsmpUtils.getPTK(expectedType)) {
            case PTK.Int8: return { '@xsi:type': 'Types:Int8Value', '@Value': value.value } as Types.Int8Value;
            case PTK.Int16: return { '@xsi:type': 'Types:Int16Value', '@Value': value.value } as Types.Int16Value;
            case PTK.Int32: return { '@xsi:type': 'Types:Int32Value', '@Value': value.value } as Types.Int32Value;
            case PTK.Int64: return { '@xsi:type': 'Types:Int64Value', '@Value': value.value } as Types.Int64Value;
            case PTK.UInt8: return { '@xsi:type': 'Types:UInt8Value', '@Value': value.value } as Types.UInt8Value;
            case PTK.UInt16: return { '@xsi:type': 'Types:UInt16Value', '@Value': value.value } as Types.UInt16Value;
            case PTK.UInt32: return { '@xsi:type': 'Types:UInt32Value', '@Value': value.value } as Types.UInt32Value;
            case PTK.UInt64: return { '@xsi:type': 'Types:UInt64Value', '@Value': value.value } as Types.UInt64Value;
            default: return { '@xsi:type': 'Types:Value' } as Types.Value;
        }
    }

    protected convertUnsuffixedFloatValue(value: ast.FloatValue, expectedType: ast.Type | undefined): Types.Value {
        switch (XsmpUtils.getPTK(expectedType)) {
            case PTK.Float32: return { '@xsi:type': 'Types:Float32Value', '@Value': Number.parseFloat(value.value) } as Types.Float32Value;
            case PTK.Float64: return { '@xsi:type': 'Types:Float64Value', '@Value': Number.parseFloat(value.value) } as Types.Float64Value;
            default: return { '@xsi:type': 'Types:Value' } as Types.Value;
        }
    }

    protected convertStructureElements(value: ast.StructureValue, expectedType: ast.Type | undefined): Types.Value[] {
        if (!ast.isStructure(expectedType)) {
            return value.elements.map(element => this.convertValue(element));
        }

        const fields = this.cfgPathResolver.getFieldCandidatesForType(expectedType) as ast.Field[];
        const usedFields = new Set<string>();
        const nextPositionalField = this.createNextUnusedFieldSelector(fields, usedFields);

        return value.elements.map(element => {
            if (ast.isCfgStructureFieldValue(element)) {
                const field = this.getCfgStructureFieldTarget(expectedType, element.field);
                this.markFieldAsUsed(field, usedFields);
                return {
                    ...this.convertValue(element.value, element.field.unsafe ? undefined : field?.type.ref),
                    '@Field': this.getCfgStructureFieldName(element.field),
                } as Types.Value;
            }

            if (ast.isFieldValue(element)) {
                if (!element.field) {
                    return this.convertValue(element.value);
                }
                const fieldType = this.getStructureFieldPathType(expectedType, element.field);
                const firstSegment = this.pathService.getPathSegments(element.field)[0];
                const actualFirstSegment = ast.isPathMember(firstSegment) ? firstSegment.segment : firstSegment;
                this.markFieldAsUsed(ast.isPathNamedSegment(actualFirstSegment) ? this.getNamedStructureField(expectedType, actualFirstSegment) : undefined, usedFields);
                return {
                    ...this.convertValue(element.value, element.field.unsafe ? undefined : fieldType),
                    '@Field': this.pathService.stringifyPath(element.field),
                } as Types.Value;
            }

            const field = nextPositionalField();
            this.markFieldAsUsed(field, usedFields);
            return this.convertValue(element, field?.type.ref);
        });
    }

    convertValue(value: ast.Value, expectedType?: ast.Type): Types.Value {
        switch (value.$type) {
            case ast.BoolValue.$type: return { '@xsi:type': 'Types:BoolValue', '@Value': (value as ast.BoolValue).value } as Types.BoolValue;
            case ast.Char8Value.$type: return { '@xsi:type': 'Types:Char8Value', '@Value': (value as ast.Char8Value).value } as Types.Char8Value;
            case ast.DateTimeValue.$type: return { '@xsi:type': 'Types:DateTimeValue', '@Value': (value as ast.DateTimeValue).value.slice(1, -3) } as Types.DateTimeValue;
            case ast.DurationValue.$type: return { '@xsi:type': 'Types:DurationValue', '@Value': (value as ast.DurationValue).value.slice(1, -2) } as Types.DurationValue;
            case ast.FloatValue.$type: return this.convertUnsuffixedFloatValue(value as ast.FloatValue, expectedType);
            case ast.Float32Value.$type: return { '@xsi:type': 'Types:Float32Value', '@Value': Number.parseFloat((value as ast.Float32Value).value) } as Types.Float32Value;
            case ast.Float64Value.$type: return { '@xsi:type': 'Types:Float64Value', '@Value': Number.parseFloat((value as ast.Float64Value).value) } as Types.Float64Value;
            case ast.IntValue.$type: return this.convertUnsuffixedIntValue(value as ast.IntValue, expectedType);
            case ast.Int8Value.$type: return { '@xsi:type': 'Types:Int8Value', '@Value': BigInt((value as ast.Int8Value).value) } as Types.Int8Value;
            case ast.Int16Value.$type: return { '@xsi:type': 'Types:Int16Value', '@Value': (value as ast.Int16Value).value } as Types.Int16Value;
            case ast.Int32Value.$type: return { '@xsi:type': 'Types:Int32Value', '@Value': (value as ast.Int32Value).value } as Types.Int32Value;
            case ast.Int64Value.$type: return { '@xsi:type': 'Types:Int64Value', '@Value': (value as ast.Int64Value).value } as Types.Int64Value;
            case ast.UInt8Value.$type: return { '@xsi:type': 'Types:UInt8Value', '@Value': (value as ast.UInt8Value).value } as Types.UInt8Value;
            case ast.UInt16Value.$type: return { '@xsi:type': 'Types:UInt16Value', '@Value': (value as ast.UInt16Value).value } as Types.UInt16Value;
            case ast.UInt32Value.$type: return { '@xsi:type': 'Types:UInt32Value', '@Value': (value as ast.UInt32Value).value } as Types.UInt32Value;
            case ast.UInt64Value.$type: return { '@xsi:type': 'Types:UInt64Value', '@Value': (value as ast.UInt64Value).value } as Types.UInt64Value;
            case ast.EnumerationValue.$type: {
                const enumValue = value as ast.EnumerationValue;
                if (enumValue.value !== undefined)
                    return { '@xsi:type': 'Types:EnumerationValue', '@Value': enumValue.value } as Types.EnumerationValue;
                const literalValue = enumValue.reference?.ref?.value;
                if (!literalValue) {
                    return { '@xsi:type': 'Types:EnumerationValue' } as Types.EnumerationValue;
                }
                return { '@xsi:type': 'Types:EnumerationValue', '@Value': this.toEnumerationValue(literalValue), '@Literal': Solver.getValue(literalValue)?.enumerationLiteral()?.getValue().name } as Types.EnumerationValue;
            }
            case ast.String8Value.$type: return { '@xsi:type': 'Types:String8Value', '@Value': (value as ast.String8Value).value } as Types.String8Value;
            case ast.ArrayValue.$type: {
                return this.convertRuntimeArrayValue(value as ast.ArrayValue, ast.isArrayType(expectedType) ? expectedType : undefined);
            }
            case ast.StructureValue.$type:
                return { '@xsi:type': 'Types:StructureValue', FieldValue: this.convertStructureElements(value as ast.StructureValue, expectedType) } as Types.StructureValue;
            case ast.CfgStructureFieldValue.$type: {
                const fieldValue = value as ast.CfgStructureFieldValue;
                return {
                    ...this.convertValue(fieldValue.value, fieldValue.field.unsafe ? undefined : this.getCfgStructureFieldType(expectedType, fieldValue.field)),
                    '@Field': this.getCfgStructureFieldName(fieldValue.field),
                };
            }
            case ast.FieldValue.$type: return {
                ...this.convertValue((value as ast.FieldValue).value, this.getResolvedFieldValueType(value as ast.FieldValue)),
                '@Field': this.pathService.stringifyPath((value as ast.FieldValue).field)
            };
            default: return { '@xsi:type': 'Types:Value' } as Types.Value;
        }
    }

    protected createNextUnusedFieldSelector(fields: readonly ast.Field[], usedFields: ReadonlySet<string>): () => ast.Field | undefined {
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

    protected markFieldAsUsed(field: ast.Field | undefined, usedFields: Set<string>): void {
        if (field?.name && !usedFields.has(field.name)) {
            usedFields.add(field.name);
        }
    }

    convertConfigurationUsage(include: ast.ConfigurationUsage): Configuration.ConfigurationUsage {
        return {
            '@Path': this.pathService.stringifyPath(include.path),
            Configuration: this.convertXlink(include.configuration, include),
        };
    }

    async generateLinkBase(linkBase: ast.LinkBase, files: GeneratedFiles, notice: string | undefined): Promise<void> {
        const fileName = UriUtils.basename(AstUtils.getDocument(linkBase).uri).replace(/\.xsmplnk$/, '.smplnk');
        await files.write('smp', fileName, () => this.doGenerateLinkBase(linkBase, notice));
    }
    async doGenerateLinkBase(linkBase: ast.LinkBase, notice: string | undefined): Promise<string> {
        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'LinkBase:LinkBase': this.convertLinkBase(linkBase),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);
        return doc.end({ prettyPrint: true });
    }

    protected convertLinkBase(linkBase: ast.LinkBase): LinkBase.LinkBase {
        const id = this.docHelper.getId(linkBase) ?? linkBase.name;
        return {
            '@xmlns:Elements': 'http://www.ecss.nl/smp/2019/Core/Elements',
            '@xmlns:LinkBase': 'http://www.ecss.nl/smp/2025/Smdl/LinkBase',
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': linkBase.name,
            '@Title': this.docHelper.getTitle(linkBase),
            '@Date': this.convertDate(this.docHelper.getDate(linkBase)),
            '@Creator': this.docHelper.getCreator(linkBase),
            '@Version': this.docHelper.getVersion(linkBase),
            Description: this.docHelper.getDescription(linkBase),
            Metadata: linkBase.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Component: linkBase.elements.filter(ast.isComponentLinkBase).map(component => this.convertComponentLinkBase(component)),
        };
    }

    convertComponentLinkBase(linkBase: ast.ComponentLinkBase): LinkBase.ComponentLinkBase {
        return {
            '@Path': this.pathService.stringifyPath(linkBase.name)!,
            Link: linkBase.elements.filter(ast.isLink).map(link => this.convertLink(link)),
            Component: linkBase.elements.filter(ast.isComponentLinkBase).map(component => this.convertComponentLinkBase(component)),
        };
    }
    convertLink(link: ast.Link): LinkBase.Link {
        const ownerPath = this.pathService.stringifyPath(link.ownerPath);
        const clientPath = this.pathService.stringifyPath(link.clientPath);
        switch (link.$type) {
            case ast.EventLink.$type: return { '@xsi:type': 'LinkBase:EventLink', OwnerPath: ownerPath, ClientPath: clientPath } as LinkBase.EventLink;
            case ast.FieldLink.$type: return { '@xsi:type': 'LinkBase:FieldLink', OwnerPath: ownerPath, ClientPath: clientPath } as LinkBase.FieldLink;
            case ast.InterfaceLink.$type: return {
                '@xsi:type': 'LinkBase:InterfaceLink',
                OwnerPath: this.pathService.stringifyInterfaceLinkOwnerPath((link as ast.InterfaceLink).sourcePath) ?? '',
                ClientPath: clientPath,
                Reference: this.pathService.stringifyInterfaceLinkReference((link as ast.InterfaceLink).sourcePath) ?? '',
                BackReference: this.pathService.stringifyLocalNamedReference((link as ast.InterfaceLink).backReference, false)
            } as LinkBase.InterfaceLink;
            default: return { '@xsi:type': 'LinkBase:Link', OwnerPath: ownerPath, ClientPath: clientPath } as LinkBase.Link;
        }
    }

    async generateAssembly(assembly: ast.Assembly, files: GeneratedFiles, notice: string | undefined): Promise<void> {
        const fileName = UriUtils.basename(AstUtils.getDocument(assembly).uri).replace(/\.xsmpasb$/, '.smpasb');
        await files.write('smp', fileName, () => this.doGenerateAssembly(assembly, notice));
    }
    async doGenerateAssembly(assembly: ast.Assembly, notice: string | undefined): Promise<string> {
        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'Assembly:Assembly': this.convertAssembly(assembly),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);
        return doc.end({ prettyPrint: true });
    }

    protected convertAssembly(assembly: ast.Assembly): Assembly.Assembly {
        const id = this.docHelper.getId(assembly) ?? assembly.name;
        return {
            '@xmlns:Elements': 'http://www.ecss.nl/smp/2019/Core/Elements',
            '@xmlns:Types': 'http://www.ecss.nl/smp/2019/Core/Types',
            '@xmlns:LinkBase': 'http://www.ecss.nl/smp/2025/Smdl/LinkBase',
            '@xmlns:Assembly': 'http://www.ecss.nl/smp/2025/Smdl/Assembly',
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': assembly.name,
            '@Title': this.docHelper.getTitle(assembly),
            '@Date': this.convertDate(this.docHelper.getDate(assembly)),
            '@Creator': this.docHelper.getCreator(assembly),
            '@Version': this.docHelper.getVersion(assembly),
            Description: this.docHelper.getDescription(assembly),
            Metadata: assembly.attributes.map(attribute => this.convertMetadata(attribute, id)),
            ComponentConfiguration: assembly.configurations.map(configuration => this.convertAssemblyComponentConfiguration(configuration)),
            Parameter: assembly.parameters.map(parameter => this.convertTemplateParameter(parameter)),
            Model: this.convertModelInstance(assembly.model)
        };
    }

    convertModelInstance(model: ast.ModelInstance): Assembly.ModelInstance {
        return {
            '@Name': model.name,
            Description: this.docHelper.getDescription(model),
            '@Implementation': this.getModelInstanceImplementation(model),
            Assembly: model.elements.filter(ast.isSubInstance).filter(instance => ast.isAssemblyInstance(instance.instance)).map(instance => this.convertAssemblyInstance(instance)),
            Model: model.elements.filter(ast.isSubInstance).filter(instance => ast.isModelInstance(instance.instance)).map(instance => this.convertSubModelInstance(instance)),
            Link: model.elements.filter(ast.isLink).map(link => this.convertLink(link)),
            FieldValue: model.elements.filter(ast.isFieldValue).map(value => this.convertValue(value)),
            Invocation: model.elements.filter(ast.isInvocation).map(invocation => this.convertInvocation(invocation)),
            GlobalEventHandler: model.elements.filter(ast.isGlobalEventHandler).map(handler => this.convertGlobalEventHandler(handler)),

        };
    }

    protected getModelInstanceImplementation(model: ast.ModelInstance): string {
        if (model.implementation?.ref) {
            return XsmpUtils.fqn(model.implementation.ref, '::');
        }
        if (model.implementation?.$refText) {
            return model.implementation.$refText.replaceAll('.', '::');
        }
        if (model.strImplementation !== undefined) {
            return model.strImplementation;
        }
        const component = this.instancePathResolver.getModelInstanceComponent(model);
        return component ? XsmpUtils.fqn(component, '::') : '';
    }

    convertAssemblyInstance(instance: ast.SubInstance): Assembly.AssemblyInstance {
        const assembly = instance.instance as ast.AssemblyInstance;
        return {
            '@Container': this.getSubInstanceContainerName(instance),
            Assembly: this.filename(assembly.assembly.ref)!,
            '@Name': assembly.name,
            Description: this.docHelper.getDescription(assembly),
            Argument: assembly.arguments.map(argument => this.convertTemplateArgument(argument)),
            ModelConfiguration: assembly.elements.map(configuration => this.convertAssemblyComponentConfiguration(configuration)),
            Configuration: this.filename(assembly.configuration?.ref),
            LinkBase: this.filename(assembly.linkBase?.ref),

        };
    }
    convertSubModelInstance(instance: ast.SubInstance): Assembly.SubModelInstance {
        return {
            '@Container': this.getSubInstanceContainerName(instance),
            ...this.convertModelInstance(instance.instance as ast.ModelInstance)
        };

    }

    protected getSubInstanceContainerName(instance: ast.SubInstance): string {
        return this.pathService.stringifyLocalNamedReference(instance.container, false) ?? '';
    }
    convertTemplateArgument(parameter: ast.TemplateArgument): Assembly.TemplateArgument {

        switch (parameter.$type) {
            case ast.Int32Argument.$type: return {
                '@xsi:type': 'Assembly:Int32Argument',
                '@Name': parameter.parameter.ref?.name,
                '@Value': (parameter as ast.Int32Argument).value
            } as Assembly.Int32Argument;
            case ast.StringArgument.$type: return {
                '@xsi:type': 'Assembly:StringArgument',
                '@Name': parameter.parameter.ref?.name,
                '@Value': (parameter as ast.StringArgument).value
            } as Assembly.StringArgument;
            default: return {
                '@xsi:type': 'Assembly:TemplateArgument',
                '@Name': parameter.parameter.ref!.name,
            };
        }
    }

    convertTemplateParameter(parameter: ast.TemplateParameter): Assembly.TemplateArgument {

        switch (parameter.$type) {
            case ast.Int32Parameter.$type: return {
                '@xsi:type': 'Assembly:Int32Argument',
                '@Name': parameter.name,
                '@Value': (parameter as ast.Int32Parameter).value
            } as Assembly.Int32Argument;
            case ast.StringParameter.$type: return {
                '@xsi:type': 'Assembly:StringArgument',
                '@Name': parameter.name,
                '@Value': (parameter as ast.StringParameter).value
            } as Assembly.StringArgument;
            default: return {
                '@xsi:type': 'Assembly:TemplateArgument',
                '@Name': parameter.name,
            };
        }
    }

    convertAssemblyComponentConfiguration(component: ast.AssemblyComponentConfiguration): Assembly.ComponentConfiguration {
        return {
            '@InstancePath': this.pathService.stringifyPath(component.name),
            FieldValue: component.elements.filter(ast.isValue).map(value => this.convertValue(value as ast.Value)),
            Invocation: component.elements.filter(ast.isInvocation).map(invocation => this.convertInvocation(invocation)),
            GlobalEventHandler: component.elements.filter(ast.isGlobalEventHandler).map(handler => this.convertGlobalEventHandler(handler)),
        };
    }

    convertInvocation(invocation: ast.Invocation): Assembly.Invocation {
        switch (invocation.$type) {
            case ast.OperationCall.$type: return {
                '@xsi:type': 'Assembly:OperationCall',
                '@Operation': this.pathService.stringifyLocalNamedReference((invocation as ast.OperationCall).operation, false) ?? '',
                Parameter: (invocation as ast.OperationCall).parameters.map(parameter => this.convertParameterValue(parameter))
            } as Assembly.OperationCall;
            case ast.PropertyValue.$type: return {
                '@xsi:type': 'Assembly:PropertyValue',
                '@Property': this.pathService.stringifyLocalNamedReference((invocation as ast.PropertyValue).property, false) ?? '',
                Value: this.convertValue((invocation as ast.PropertyValue).value, this.getResolvedAssemblyPropertyType(invocation as ast.PropertyValue))
            } as Assembly.PropertyValue;
            default: return { '@xsi:type': 'Assembly:Invocation' } as Assembly.Invocation;
        }
    }

    convertParameterValue(value: ast.ParameterValue): Assembly.ParameterValue | Schedule.ParameterValue {
        return { Value: this.convertValue(value.value, this.getResolvedOperationParameterType(value)), '@Parameter': value.parameter };
    }

    convertGlobalEventHandler(handler: ast.GlobalEventHandler): Assembly.GlobalEventHandler {
        return {
            '@EntryPointName': this.pathService.stringifyLocalNamedReference(handler.entryPoint, false) ?? '',
            '@GlobalEventName': handler.globalEventName
        };
    }

    async generateSchedule(schedule: ast.Schedule, files: GeneratedFiles, notice: string | undefined): Promise<void> {
        const fileName = UriUtils.basename(AstUtils.getDocument(schedule).uri).replace(/\.xsmpsed$/, '.smpsed');
        await files.write('smp', fileName, () => this.doGenerateSchedule(schedule, notice));
    }
    async doGenerateSchedule(schedule: ast.Schedule, notice: string | undefined): Promise<string> {
        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'Schedule:Schedule': this.convertSchedule(schedule),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);
        return doc.end({ prettyPrint: true });
    }

    protected convertSchedule(schedule: ast.Schedule): Schedule.Schedule {
        const id = this.docHelper.getId(schedule) ?? schedule.name;
        const eventIndexes = new Map<string, number>();
        return {
            '@xmlns:Elements': 'http://www.ecss.nl/smp/2019/Core/Elements',
            '@xmlns:Types': 'http://www.ecss.nl/smp/2019/Core/Types',
            '@xmlns:LinkBase': 'http://www.ecss.nl/smp/2025/Smdl/LinkBase',
            '@xmlns:Assembly': 'http://www.ecss.nl/smp/2025/Smdl/Assembly',
            '@xmlns:Schedule': 'http://www.ecss.nl/smp/2025/Smdl/Schedule',
            '@xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
            '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            '@xmlns:xlink': 'http://www.w3.org/1999/xlink',
            '@Id': id,
            '@Name': schedule.name,
            '@Title': this.docHelper.getTitle(schedule),
            '@Date': this.convertDate(this.docHelper.getDate(schedule)),
            '@Creator': this.docHelper.getCreator(schedule),
            '@Version': this.docHelper.getVersion(schedule),
            Description: this.docHelper.getDescription(schedule),
            Metadata: schedule.attributes.map(attribute => this.convertMetadata(attribute, id)),
            Parameter: schedule.parameters.map(parameter => this.convertTemplateParameter(parameter)),
            EpochTime: schedule.epochTime,
            MissionStart: schedule.missionStart,
            Task: schedule.elements.filter(ast.isTask).map(task => this.convertTask(task)),
            Event: schedule.elements.filter(ast.isEvent).map(event => {
                const index = (eventIndexes.get(event.$type) ?? 0) + 1;
                eventIndexes.set(event.$type, index);
                return this.convertEvent(event, index);
            }),
        };
    }

    convertTask(task: ast.Task): Schedule.Task {
        const activityIndexes = new Map<string, number>();
        return {
            ...this.convertNamedElement(task),
            Activity: task.elements.map(activity => {
                const index = (activityIndexes.get(activity.$type) ?? 0) + 1;
                activityIndexes.set(activity.$type, index);
                return this.convertActivity(activity, index);
            })
        };
    }
    private getSiblingTypeIndex<T extends AstNode & { $type: string }>(element: T, siblings: readonly T[]): number {
        let index = 0;
        for (const sibling of siblings) {
            if (sibling.$type === element.$type) {
                index++;
            }
            if (sibling === element) {
                return index;
            }
        }
        return 1;
    }
    private convertGeneratedActivityElement(activity: ast.Activity, index?: number): Elements.NamedElement {
        const task = AstUtils.getContainerOfType(activity, ast.isTask);
        index ??= task ? this.getSiblingTypeIndex(activity, task.elements) : (activity.$containerIndex ?? 0) + 1;
        const name = `${activity.$type}${index}`;
        return this.convertGeneratedNamedElement(task ? `${this.getId(task)}.${name}` : name, name);
    }
    private convertGeneratedEventElement(event: ast.Event, index?: number): Elements.NamedElement {
        const schedule = AstUtils.getContainerOfType(event, ast.isSchedule);
        if (index === undefined) {
            const events = schedule?.elements.filter(ast.isEvent) ?? [];
            index = events.length > 0 ? this.getSiblingTypeIndex(event, events) : (event.$containerIndex ?? 0) + 1;
        }
        const name = `${event.$type}${index}`;
        return this.convertGeneratedNamedElement(schedule ? `${this.getId(schedule)}.${name}` : name, name);
    }
    convertActivity(activity: ast.Activity, index?: number): Schedule.Activity {
        switch (activity.$type) {
            case ast.CallOperation.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:CallOperation',
                    OperationPath: this.pathService.stringifyPath((activity as ast.CallOperation).operationPath),
                    Parameter: (activity as ast.CallOperation).parameters.map(parameter => this.convertParameterValue(parameter))
                } as Schedule.CallOperation;
            case ast.EmitGlobalEvent.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:EmitGlobalEvent',
                    EventName: (activity as ast.EmitGlobalEvent).eventName,
                    synchronous: !(activity as ast.EmitGlobalEvent).asynchronous
                } as Schedule.EmitGlobalEvent;
            case ast.ExecuteTask.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:ExecuteTask',
                    '@Root': this.pathService.stringifyPath((activity as ast.ExecuteTask).root),
                    Task: this.convertXlink((activity as ast.ExecuteTask).task, activity),
                    Argument: (activity as ast.ExecuteTask).parameter.map(parameter => this.convertTemplateArgument(parameter)),
                } as Schedule.ExecuteTask;
            case ast.SetProperty.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:SetProperty',
                    PropertyPath: this.pathService.stringifyPath((activity as ast.SetProperty).propertyPath),
                    Value: this.convertValue((activity as ast.SetProperty).value, this.getResolvedSchedulePropertyType(activity as ast.SetProperty)),
                } as Schedule.SetProperty;
            case ast.Transfer.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:Transfer',
                    OutputFieldPath: this.pathService.stringifyPath((activity as ast.Transfer).outputFieldPath),
                    InputFieldPath: this.pathService.stringifyPath((activity as ast.Transfer).inputFieldPath),
                } as Schedule.Transfer;
            case ast.Trigger.$type:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:Trigger',
                    EntryPoint: this.pathService.stringifyPath((activity as ast.Trigger).entryPoint),
                } as Schedule.Trigger;
            default:
                return {
                    ...this.convertGeneratedActivityElement(activity, index),
                    '@xsi:type': 'Schedule:Activity',
                } as Schedule.Activity;
        }
    }

    private convertEventBase(event: ast.Event, index?: number): Schedule.Event {
        return {
            ...this.convertGeneratedEventElement(event, index),
            '@xsi:type': `Schedule:${event.$type}`,
            Task: this.convertXlink(event.task, event),
            '@CycleTime': event.cycleTime,
            '@RepeatCount': event.repeatCount,
        };
    }

    private convertScheduleTimeKind(timeKind?: string): string | undefined {
        switch (timeKind) {
            case 'epoch':
                return 'EpochTime';
            case 'mission':
                return 'MissionTime';
            case 'simulation':
                return 'SimulationTime';
            case 'zulu':
                return 'ZuluTime';
            default:
                return timeKind;
        }
    }

    convertEvent(event: ast.Event, index?: number): Schedule.Event {
        switch (event.$type) {
            case ast.EpochEvent.$type:
                return {
                    ...this.convertEventBase(event, index),
                    '@EpochTime': (event as ast.EpochEvent).epochTime,
                } as Schedule.EpochEvent;
            case ast.MissionEvent.$type:
                return {
                    ...this.convertEventBase(event, index),
                    '@MissionTime': (event as ast.MissionEvent).missionTime,
                } as Schedule.MissionEvent;
            case ast.SimulationEvent.$type:
                return {
                    ...this.convertEventBase(event, index),
                    '@SimulationTime': (event as ast.SimulationEvent).simulationTime,
                } as Schedule.SimulationEvent;
            case ast.ZuluEvent.$type:
                return {
                    ...this.convertEventBase(event, index),
                    '@ZuluTime': (event as ast.ZuluEvent).zuluTime,
                } as Schedule.ZuluEvent;
            case ast.GlobalEventTriggeredEvent.$type:
                return {
                    ...this.convertEventBase(event, index),
                    '@StartEvent': (event as ast.GlobalEventTriggeredEvent).startEvent,
                    '@StopEvent': (event as ast.GlobalEventTriggeredEvent).stopEvent,
                    '@TimeKind': this.convertScheduleTimeKind((event as ast.GlobalEventTriggeredEvent).timeKind),
                    '@Delay': (event as ast.GlobalEventTriggeredEvent).delay,
                } as Schedule.GlobalEventTriggeredEvent;
            default:
                return this.convertEventBase(event, index);
        }
    }

    public async doGeneratePackage(catalogue: ast.Catalogue, notice: string | undefined): Promise<string> {

        const obj = {
            '!notice': notice,
            '!generatedBy': this.generatedBy(),
            'Package:Package': await this.convertPackage(catalogue),
        },
            doc = create({ version: '1.0', encoding: 'UTF-8' }, obj);
        return doc.end({ prettyPrint: true });
    }

    public async generateCatalogue(catalogue: ast.Catalogue, files: GeneratedFiles, notice: string | undefined): Promise<void> {

        const fileName = UriUtils.basename(AstUtils.getDocument(catalogue).uri).replace(/\.xsmpcat$/, '.smpcat');
        await files.write('smp', fileName, () => this.doGenerateCatalogue(catalogue, notice));

    }

    public async generatePackage(catalogue: ast.Catalogue, files: GeneratedFiles, notice: string | undefined): Promise<void> {
        const fileName = UriUtils.basename(AstUtils.getDocument(catalogue).uri).replace(/\.x?smpcat$/, '.smppkg');
        await files.write('smp', fileName, () => this.doGeneratePackage(catalogue, notice));

    }
}
