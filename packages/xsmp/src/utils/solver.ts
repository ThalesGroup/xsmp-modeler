import * as ast from '../generated/ast-partial.js';
import { AstUtils, diagnosticData, type ValidationAcceptor } from 'langium';
import * as Duration from './duration.js';
import { parseDateTime } from './date-time.js';
import { escape, fqn, getPTK, isConstantVisibleFrom } from './xsmp-utils.js';
import { type FloatingPTK, type IntegralPTK, isFloatingType, isIntegralType, PTK } from './primitive-type-kind.js';

import { Location } from 'vscode-languageserver';
import * as IssueCodes from '../validation/xsmpcat-issue-codes.js';

const EVALUATING = Symbol('evaluating constant');

// Values and cycle state belong to one public evaluation, never to a document cache.
interface EvaluationContext {
    values: Map<ast.Constant, Value<unknown> | undefined | typeof EVALUATING>;
    cycle?: ast.Constant;
}

abstract class Value<T> {

    abstract getValue(): boolean | bigint | number | string | ast.EnumerationLiteral

    abstract primitiveTypeKind(): PTK

    //Convertion functions
    boolValue(): BoolValue | undefined { return undefined; }
    enumerationLiteral(): EnumerationLiteralValue | undefined { return undefined; }
    integralValue(_type: IntegralPTK): IntegralValue | undefined { return undefined; }
    floatValue(_type: FloatingPTK): FloatValue | undefined { return undefined; }
    stringValue(): StringValue | undefined { return undefined; }
    charValue(): CharValue | undefined { return undefined; }

    // Unary operations
    not(): BoolValue | undefined { return undefined; }
    unaryComplement(): Value<T> | undefined { return undefined; }
    plus<U>(): Value<U> | undefined { return undefined; }
    negate<U>(): Value<U> | undefined { return undefined; }

    // Binary operations
    logicalOr(val: Value<T>): BoolValue | undefined {
        const left = this.boolValue()?.getValue(),
            right = val.boolValue()?.getValue();
        if (left !== undefined && right !== undefined) { return new BoolValue(left || right); }
        return undefined;
    }
    logicalAnd(val: Value<T>): BoolValue | undefined {
        const left = this.boolValue(),
            right = val.boolValue();
        if (left !== undefined && right !== undefined) { return new BoolValue(left.value && right.value); }
        return undefined;
    }
    or<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    and<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    xor<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    add<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    subtract<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    divide<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    multiply<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    remainder<U>(_val: Value<T>): Value<U> | undefined { return undefined; }
    shiftLeft<U>(_n: Value<T>): Value<U> | undefined { return undefined; }
    shiftRight<U>(_n: Value<T>): Value<U> | undefined { return undefined; }

    equal(_val: Value<T>): BoolValue | undefined { return undefined; }
    notEqual(_val: Value<T>): BoolValue | undefined { return undefined; }
    lessEqual(_val: Value<T>): BoolValue | undefined { return undefined; }
    greaterEqual(_val: Value<T>): BoolValue | undefined { return undefined; }
    less(_val: Value<T>): BoolValue | undefined { return undefined; }
    greater(_val: Value<T>): BoolValue | undefined { return undefined; }

}

export class BoolValue extends Value<BoolValue> {
    readonly value: boolean;
    constructor(value: boolean) {
        super();
        this.value = value;
    }
    override toString(): string { return this.value.toString(); }
    override not(): BoolValue { return new BoolValue(!this.value); }
    override getValue(): boolean { return this.value; }
    override primitiveTypeKind(): PTK { return PTK.Bool; }
    override boolValue(): this { return this; }
    override integralValue(type: IntegralPTK): IntegralValue { return new IntegralValue(BigInt(this.value), type); }
    override floatValue(type: FloatingPTK): FloatValue { return new FloatValue(Number(this.value), type); }
    override equal(val: BoolValue): BoolValue { return new BoolValue(this.value === val.value); }
    override notEqual(val: BoolValue): BoolValue { return new BoolValue(this.value !== val.value); }
    override less(val: BoolValue): BoolValue { return new BoolValue(Number(this.value) < Number(val.value)); }
    override greater(val: BoolValue): BoolValue { return new BoolValue(Number(this.value) > Number(val.value)); }
    override lessEqual(val: BoolValue): BoolValue { return new BoolValue(Number(this.value) <= Number(val.value)); }
    override greaterEqual(val: BoolValue): BoolValue { return new BoolValue(Number(this.value) >= Number(val.value)); }
}
export class StringValue extends Value<StringValue> {
    readonly value: string;
    constructor(value: string) {
        super();
        this.value = value;
    }
    override toString(): string { return `"${escape(this.value.toString())}"`; }
    override getValue(): string { return this.value; }
    override primitiveTypeKind(): PTK { return PTK.String8; }
    override stringValue(): this | undefined { return this; }

    override integralValue(type: IntegralPTK): IntegralValue | undefined {
        if (type === PTK.DateTime) {
            const value = parseDateTime(this.value);
            if (value === undefined) {
                return undefined;
            }
            const result = new IntegralValue(value, type);
            return result.value === value ? result : undefined;
        }
        else if (type === PTK.Duration) {
            try {
                const value = Duration.parse(this.value);
                const result = new IntegralValue(value, type);
                return result.value === value ? result : undefined;
            }
            catch {
                return undefined;
            }
        }
        return undefined;
    }

}
export class CharValue extends Value<CharValue> {
    readonly value: string;
    constructor(value: string) {
        super();
        this.value = value;
    }
    override toString(): string { return `'${escape(this.value.toString())}'`; }
    override getValue(): string { return this.value; }
    override primitiveTypeKind(): PTK { return PTK.Char8; }
    override charValue(): this | undefined { return this; }
}

export class EnumerationLiteralValue extends Value<EnumerationLiteralValue> {
    readonly value: ast.EnumerationLiteral;
    constructor(value: ast.EnumerationLiteral) {
        super();
        this.value = value;
    }
    override toString(): string { return this.value.name??''; }
    override getValue(): ast.EnumerationLiteral { return this.value; }
    override enumerationLiteral(): this { return this; }
    override primitiveTypeKind(): PTK { return PTK.Enum; }

}
export class IntegralValue extends Value<IntegralValue> {
    readonly value: bigint;
    readonly type: IntegralPTK;

    public static of(expr: ast.IntegerLiteral, accept?: ValidationAcceptor): IntegralValue | undefined {
        let text = expr.text?.replaceAll("'", '') ?? '';
        let isUnsigned = false;
        let isLong = false;

        if (text.endsWith('u') || text.endsWith('U')) {
            isUnsigned = true;
            text = text.slice(0, -1);
        }
        if (text.endsWith('l') || text.endsWith('L')) {
            isLong = true;
            text = text.slice(0, -1);
        }
        if (text.endsWith('u') || text.endsWith('U')) {
            isUnsigned = true;
            text = text.slice(0, -1);
        }
        // A leading zero followed by octal digits is C-style octal (e.g. 017 === 15), which is
        // how the C++ generator emits it; BigInt() would otherwise read it as decimal.
        const value = /^0[0-7]+$/.test(text) ? BigInt(`0o${text.slice(1)}`) : BigInt(text);

        // Decimal literals without U have only signed candidate types in C++.
        const decimal = /^(?:0|[1-9][0-9]*)$/.test(text);
        let type: IntegralPTK;
        if (isUnsigned) {
            type = isLong || value > 0xFFFFFFFFn ? PTK.UInt64 : PTK.UInt32;
        } else if (!isLong && value <= 0x7FFFFFFFn) {
            type = PTK.Int32;
        } else if (!decimal && !isLong && value <= 0xFFFFFFFFn) {
            type = PTK.UInt32;
        } else {
            type = !decimal && value > 0x7FFFFFFFFFFFFFFFn ? PTK.UInt64 : PTK.Int64;
        }

        const result = new IntegralValue(value, type);
        if (result.value !== value) {
            if (accept) {
                accept('error', `Conversion overflow for type ${PTK[type]}.`, { node: expr });
            }
            return undefined;
        }
        return result;
    }

    constructor(value: bigint, type: IntegralPTK) {
        super();
        switch (type) {
            case PTK.Int8: this.value = BigInt.asIntN(8, value); break;
            case PTK.Int16: this.value = BigInt.asIntN(16, value); break;
            case PTK.Int32: this.value = BigInt.asIntN(32, value); break;
            case PTK.Duration:
            case PTK.DateTime:
            case PTK.Int64: this.value = BigInt.asIntN(64, value); break;
            case PTK.UInt8: this.value = BigInt.asUintN(8, value); break;
            case PTK.UInt16: this.value = BigInt.asUintN(16, value); break;
            case PTK.UInt32: this.value = BigInt.asUintN(32, value); break;
            case PTK.UInt64: this.value = BigInt.asUintN(64, value); break;
        }

        this.type = type;

    }
    override toString(): string { return this.value.toString(); }
    override getValue(): bigint { return this.value; }
    override primitiveTypeKind(): IntegralPTK { return this.type; }
    override boolValue(): BoolValue { return new BoolValue(this.value !== BigInt(0)); }
    override integralValue(type: IntegralPTK): IntegralValue | undefined {
        if (this.type === type) {
            return this;
        }
        const result = new IntegralValue(this.value, type);
        if (result.value !== this.value) {
            return undefined;
        }
        return result;
    }
    override floatValue(type: FloatingPTK): FloatValue { return new FloatValue(Number(this.value), type); }
    override charValue(): CharValue | undefined {
        if (this.value < 0n || this.value > 0xFFn) {
            return undefined;
        }
        return new CharValue(String.fromCodePoint(Number(this.value)));
    }

    override unaryComplement(): IntegralValue { return new IntegralValue(~this.value, this.promote(PTK.Int32)); }
    override plus(): IntegralValue { return new IntegralValue(this.value, this.promote(PTK.Int32)); }
    override negate(): IntegralValue { return this.arithmeticResult(-this.value, this.promote(PTK.Int32)); }
    promote(type: IntegralPTK): IntegralPTK {
        if (this.type === PTK.UInt64 || type === PTK.UInt64) return PTK.UInt64;
        if (this.type === PTK.Int64 || this.type === PTK.DateTime || this.type === PTK.Duration
            || type === PTK.Int64 || type === PTK.DateTime || type === PTK.Duration) return PTK.Int64;
        if (this.type === PTK.UInt32 || type === PTK.UInt32) return PTK.UInt32;
        return PTK.Int32;
    }
    override or(val: IntegralValue): IntegralValue { return new IntegralValue(this.value | val.value, this.promote(val.type)); }
    override and(val: IntegralValue): IntegralValue { return new IntegralValue(this.value & val.value, this.promote(val.type)); }
    override xor(val: IntegralValue): IntegralValue { return new IntegralValue(this.value ^ val.value, this.promote(val.type)); }
    private arithmeticResult(value: bigint, type: IntegralPTK): IntegralValue {
        const result = new IntegralValue(value, type);
        if (type !== PTK.UInt32 && type !== PTK.UInt64 && result.value !== value) {
            throw new Error('Signed arithmetic overflow.');
        }
        return result;
    }
    override add(val: IntegralValue): IntegralValue { return this.arithmeticResult(this.value + val.value, this.promote(val.type)); }
    override subtract(val: IntegralValue): IntegralValue { return this.arithmeticResult(this.value - val.value, this.promote(val.type)); }
    override divide(val: IntegralValue): IntegralValue {
        if (val.value === 0n) { throw new Error('Division by zero.'); }
        return this.arithmeticResult(this.value / val.value, this.promote(val.type));
    }
    override multiply(val: IntegralValue): IntegralValue { return this.arithmeticResult(this.value * val.value, this.promote(val.type)); }
    override remainder(val: IntegralValue): IntegralValue {
        if (val.value === 0n) { throw new Error('Division by zero.'); }
        // C++ also makes MIN % -1 invalid, although the mathematical remainder is zero.
        if (val.value === -1n) { this.arithmeticResult(-this.value, this.promote(val.type)); }
        return new IntegralValue(this.value % val.value, this.promote(val.type));
    }
    override shiftLeft(n: IntegralValue): IntegralValue {
        this.checkShiftAmount(n);
        return new IntegralValue(this.value << n.value, this.type);
    }
    override shiftRight(n: IntegralValue): IntegralValue {
        this.checkShiftAmount(n);
        return new IntegralValue(this.value >> n.value, this.type);
    }
    private checkShiftAmount(n: IntegralValue): void {
        if (n.value < 0n) { throw new Error('Shift amount must be non-negative.'); }
        const promoted = this.promote(PTK.Int32);
        const width = promoted === PTK.Int32 || promoted === PTK.UInt32 ? 32n : 64n;
        if (n.value >= width) { throw new Error(`Shift amount must be less than the promoted operand width (${width}).`); }
    }
    override equal(val: IntegralValue): BoolValue { return new BoolValue(this.value === val.value); }
    override notEqual(val: IntegralValue): BoolValue { return new BoolValue(this.value !== val.value); }
    override less(val: IntegralValue): BoolValue { return new BoolValue(this.value < val.value); }
    override greater(val: IntegralValue): BoolValue { return new BoolValue(this.value > val.value); }
    override lessEqual(val: IntegralValue): BoolValue { return new BoolValue(this.value <= val.value); }
    override greaterEqual(val: IntegralValue): BoolValue { return new BoolValue(this.value >= val.value); }
}

export class FloatValue extends Value<FloatValue> {
    readonly value: number;
    readonly type: FloatingPTK;
    constructor(value: number, type: FloatingPTK) {
        super();
        switch (type) {
            case PTK.Float32: this.value = Math.fround(value); break;
            case PTK.Float64: this.value = value; break;
        }
        this.type = type;
    }
    public static of(expr: ast.FloatingLiteral, _accept?: ValidationAcceptor): FloatValue {
        const text = expr.text?.replaceAll("'", '') ?? '';
        if (text.endsWith('f') || text.endsWith('F')) {
            return new FloatValue(Number.parseFloat(text.slice(0, -1)), PTK.Float32);
        }
        return new FloatValue(Number.parseFloat(text), PTK.Float64);
    }
    override toString(): string { return this.value.toString(); }

    override getValue(): number { return this.value; }
    override primitiveTypeKind(): FloatingPTK { return this.type; }
    override boolValue(): BoolValue { return new BoolValue(this.value !== 0); }
    override integralValue(type: IntegralPTK): IntegralValue | undefined {
        try {
            const value = BigInt(this.value);
            const result = new IntegralValue(value, type);
            return result.value === value ? result : undefined;
        } catch {
            return undefined;
        }
    }
    override floatValue(type: FloatingPTK): FloatValue {
        if (this.type === type) {
            return this;
        }

        return new FloatValue(this.value, type);
    }
    override plus(): this { return this; }
    override negate(): FloatValue { return new FloatValue(-this.value, this.type); }
    override add(val: FloatValue): FloatValue { return new FloatValue(this.value + val.value, val.type === PTK.Float64 || this.type === PTK.Float64 ? PTK.Float64 : PTK.Float32); }
    override subtract(val: FloatValue): FloatValue { return new FloatValue(this.value - val.value, val.type === PTK.Float64 || this.type === PTK.Float64 ? PTK.Float64 : PTK.Float32); }
    override divide(val: FloatValue): FloatValue { return new FloatValue(this.value / val.value, val.type === PTK.Float64 || this.type === PTK.Float64 ? PTK.Float64 : PTK.Float32); }
    override multiply(val: FloatValue): FloatValue { return new FloatValue(this.value * val.value, val.type === PTK.Float64 || this.type === PTK.Float64 ? PTK.Float64 : PTK.Float32); }
    override equal(val: FloatValue): BoolValue { return new BoolValue(this.value === val.value); }
    override notEqual(val: FloatValue): BoolValue { return new BoolValue(this.value !== val.value); }
    override less(val: FloatValue): BoolValue { return new BoolValue(this.value < val.value); }
    override greater(val: FloatValue): BoolValue { return new BoolValue(this.value > val.value); }
    override lessEqual(val: FloatValue): BoolValue { return new BoolValue(this.value <= val.value); }
    override greaterEqual(val: FloatValue): BoolValue { return new BoolValue(this.value >= val.value); }
}
type BuiltInConstants = 'PI' | 'E';
const builtInConstants = new Set<BuiltInConstants>([
    'PI', 'E'
]);
type BuiltInFloat64Function =
    'cos' | 'sin' | 'tan' | 'acos' | 'asin' | 'atan' | 'cosh' | 'sinh' | 'tanh' | 'exp' | 'log' | 'log10' | 'expm1' | 'log1p' | 'sqrt' | 'ceil' | 'floor' | 'abs';

const builtInFloat64Functions = new Set<BuiltInFloat64Function>([
    'cos', 'sin', 'tan', 'acos', 'asin', 'atan', 'cosh', 'sinh', 'tanh',
    'exp', 'log', 'log10', 'expm1', 'log1p', 'sqrt', 'ceil', 'floor', 'abs'
]);

type BuiltInFloat32Function =
    'cosf' | 'sinf' | 'tanf' | 'acosf' | 'asinf' | 'atanf' | 'coshf' | 'sinhf' | 'tanhf' |
    'expf' | 'logf' | 'log10f' | 'expm1f' | 'log1pf' | 'sqrtf' | 'ceilf' | 'floorf' | 'absf';

const builtInFloat32Functions = new Set<BuiltInFloat32Function>([
    'cosf', 'sinf', 'tanf', 'acosf', 'asinf', 'atanf', 'coshf', 'sinhf', 'tanhf',
    'expf', 'logf', 'log10f', 'expm1f', 'log1pf', 'sqrtf', 'ceilf', 'floorf', 'absf',
]);

function convertBuiltinFunction<T>(func: ast.BuiltInFunction, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    if (func.name?.endsWith('f')) {
        if (!builtInFloat32Functions.has(func.name as BuiltInFloat32Function)) {
            if (accept)
                accept('error', `Unknown built-in function '${func.name}'.`, { node: func, property: ast.BuiltInFunction.name });
            return undefined;
        }
        const value = evaluateAs(func.argument, PTK.Float32, context, accept)?.floatValue(PTK.Float32);
        return value ? new FloatValue(Math[func.name.slice(0, -1) as BuiltInFloat64Function](value.getValue()), PTK.Float32) : undefined;
    }
    if (func.name && !builtInFloat64Functions.has(func.name as BuiltInFloat64Function)) {
        if (accept)
            accept('error', `Unknown built-in function '${func.name}'.`, { node: func, property: ast.BuiltInFunction.name });
        return undefined;
    }
    const value = evaluateAs(func.argument, PTK.Float64, context, accept)?.floatValue(PTK.Float64);
    return value ? new FloatValue(Math[func.name as BuiltInFloat64Function](value.getValue()), PTK.Float64) : undefined;

}
export function getValue<T>(expression: ast.Expression | undefined, accept?: ValidationAcceptor): Value<T> | undefined {
    return evaluateRoot(expression, undefined, accept);
}

function evaluateRoot<T>(expression: ast.Expression | undefined, type: ast.Type | PTK | undefined, accept?: ValidationAcceptor): Value<T> | undefined {
    const context: EvaluationContext = { values: new Map() };
    const result = type === undefined ? evaluate<T>(expression, context, accept) : evaluateAs<T>(expression, type, context, accept);
    if (expression && context.cycle) {
        accept?.('error', `Cyclic constant initializer involving '${fqn(context.cycle)}'.`, { node: expression });
    }
    return result;
}

function evaluate<T>(expression: ast.Expression | undefined, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    if (expression) {
        switch (expression.$type) {
            case ast.IntegerLiteral.$type: return IntegralValue.of(expression as ast.IntegerLiteral, accept);
            case ast.FloatingLiteral.$type: return FloatValue.of(expression as ast.FloatingLiteral, accept);
            case ast.BooleanLiteral.$type: return new BoolValue((expression as ast.BooleanLiteral).isTrue);
            case ast.StringLiteral.$type: return new StringValue((expression as ast.StringLiteral).value.join(''));
            case ast.CharacterLiteral.$type: return new CharValue((expression as ast.CharacterLiteral).value ?? '');
            case ast.KeywordExpression.$type:
                accept?.('error', 'The nullptr literal requires a pointer type.', { node: expression });
                return undefined;
            case ast.UnaryOperation.$type: return unaryOperation(expression as ast.UnaryOperation, context, accept);
            case ast.BinaryOperation.$type: return binaryOperation(expression as ast.BinaryOperation, context, accept);
            case ast.ParenthesizedExpression.$type: return evaluate((expression as ast.ParenthesizedExpression).expr, context, accept);
            case ast.BuiltInConstant.$type: {
                const cst = expression as ast.BuiltInConstant;
                if (cst.name && !builtInConstants.has(cst.name as BuiltInConstants)) {
                    if (accept)
                        accept('error', `Unknown built-in constant '${cst.name}'.`, { node: cst, property: ast.BuiltInConstant.name });
                    return undefined;
                }
                return new FloatValue(Math[cst.name as BuiltInConstants], PTK.Float64);
            }
            case ast.BuiltInFunction.$type:
                if (!(expression as ast.BuiltInFunction).argument && accept) {
                    accept('error', 'Missing argument.', { node: expression, property: ast.BuiltInFunction.argument });
                }
                return convertBuiltinFunction(expression as ast.BuiltInFunction, context, accept);
            case ast.NamedElementReference.$type:
                {
                    const ref = expression as ast.NamedElementReference;
                    if (ast.isEnumerationLiteral(ref.value?.ref)) {
                        return new EnumerationLiteralValue(ref.value.ref);
                    }
                    else if (ast.isConstant(ref.value?.ref)) {
                        const cst = ref.value.ref;
                        if (accept && !isConstantVisibleFrom(expression, cst)) {
                            accept('error', 'The Constant is not visible.', { node: expression });
                        }
                        if (cst.type?.ref) {
                            if (context.values.has(cst)) {
                                const value = context.values.get(cst);
                                if (value === EVALUATING) {
                                    context.cycle ??= cst;
                                    return undefined;
                                }
                                return value;
                            }
                            context.values.set(cst, EVALUATING);
                            // The constant's initializer is validated at its declaration.
                            const value = evaluateAs(cst.value, cst.type.ref, context);
                            context.values.set(cst, value);
                            return value;
                        }
                    }
                }
        }
    }
    return undefined;
}
function getTypeName(type: ast.Type | PTK): string {
    if (ast.isType(type)) { return fqn(type); }
    return PTK[type];
}

function doGetValueAs<T>(expression: ast.Expression, value: Value<T>, type: ast.Type | PTK, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    const kind = ast.isType(type) ? getPTK(type) : type;
    if (isIntegralType(kind)) {
        const integralValue = value.integralValue(kind);
        if (integralValue && accept && ast.isInteger(type)) {
            const min = evaluate(type.minimum, context)?.integralValue(kind)?.getValue();
            if (min !== undefined && integralValue.getValue() < min) {
                accept('error', `Integral value shall be greater than or equal to ${min}.`, {
                    node: expression,
                    relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.minimum!.$cstNode!.range), message: min.toString() }],
                });
            }

            const max = evaluate(type.maximum, context)?.integralValue(kind)?.getValue();
            if (max !== undefined && integralValue.getValue() > max) {
                accept('error', `Integral value shall be less than or equal to ${max}.`, {
                    node: expression,
                    relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.maximum!.$cstNode!.range), message: max.toString() }],
                });
            }
        }
        return integralValue;
    }
    else if (isFloatingType(kind)) {
        const floatValue = value.floatValue(kind);
        if (floatValue && accept && ast.isFloat(type)) {
            const min = evaluate(type.minimum, context)?.floatValue(kind)?.getValue();
            if (min !== undefined) {
                if (floatValue.getValue() < min || floatValue.getValue() === min && (type.range === '<..' || type.range === '<.<')) {
                    if (type.range === '<..' || type.range === '<.<') {
                        accept('error', `Float value shall be greater than ${min}.`, {
                            node: expression,
                            relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.minimum!.$cstNode!.range), message: min.toString() }],
                        });
                    }
                    else {
                        accept('error', `Float value shall be greater than or equal to ${min}.`, {
                            node: expression,
                            relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.minimum!.$cstNode!.range), message: min.toString() }],
                        });
                    }
                }
            }

            const max = evaluate(type.maximum, context)?.floatValue(kind)?.getValue();
            if (max !== undefined) {
                if (floatValue.getValue() > max || floatValue.getValue() === max && (type.range === '..<' || type.range === '<.<')) {
                    if (type.range === '..<' || type.range === '<.<') {
                        accept('error', `Float value shall be less than ${max}.`, {
                            node: expression,
                            relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.maximum!.$cstNode!.range), message: max.toString() }],
                        });
                    }
                    else {
                        accept('error', `Float value shall be less than or equal to ${max}.`, {
                            node: expression,
                            relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.maximum!.$cstNode!.range), message: max.toString() }],
                        });
                    }
                }
            }
        }

        return floatValue;
    }
    else if (ast.isEnumeration(type)) {
        if (value instanceof EnumerationLiteralValue) {
            if (accept && value.getValue().$container !== type) {
                accept('error', `Enumeration literal ${value.getValue().name} is not of type ${type.name}.`, { node: expression });
            }
            return value;
        }
        else if (value instanceof IntegralValue) {
            const literal = type.literal.find(l => evaluateAs(l.value, PTK.Int32, context)?.getValue() === value.getValue());
            if (literal) {
                if (accept) {
                    accept('warning', 'An enumeration literal is expected.', {
                        node: expression,
                        relatedInformation: [{ location: Location.create(AstUtils.getDocument(literal).uri.toString(), literal.$cstNode!.range), message: fqn(literal) }],
                        data: diagnosticData(IssueCodes.EnumLiteralExpected)
                    });
                }
                return new EnumerationLiteralValue(literal);
            }
        }
    }
    else if (kind === PTK.Bool) { return value.boolValue(); }
    else if (kind === PTK.String8) {
        const stringValue = value.stringValue();
        if (stringValue && accept && ast.isStringType(type)) {
            const length = evaluate(type.length, context)?.integralValue(PTK.Int64)?.getValue();
            if (length !== undefined && stringValue.getValue().length > length) {
                accept('error', 'The string length exceeds the allowed length for its type.', {
                    node: expression,
                    relatedInformation: [{ location: Location.create(AstUtils.getDocument(type).uri.toString(), type.$cstNode!.range), message: length.toString() }],
                });
            }
        }
        return stringValue;
    }
    else if (kind === PTK.Char8) {
        const charValue = value.charValue();
        if (charValue) {
            if (charValue.getValue().length !== 1) {
                accept?.('error', 'A \'Char8\' shall contain exactly one character.', { node: expression });
            }
            else if (charValue.getValue().charCodeAt(0) > 0xFF) {
                accept?.('error', 'A \'Char8\' shall fit in one byte.', { node: expression });
            }
        }
        return charValue;
    }

    return undefined;
}

export function getValueAs<T>(expression: ast.Expression | undefined, type: ast.Type | PTK, accept?: ValidationAcceptor): Value<T> | undefined {
    return evaluateRoot(expression, type, accept);
}

function evaluateAs<T>(expression: ast.Expression | undefined, type: ast.Type | PTK, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    if (!expression) {
        return;
    }
    const value = evaluate(expression, context, accept);
    if (value === undefined) {
        return undefined;
    }

    const result = doGetValueAs(expression, value, type, context, accept);
    if (!result && accept) {
        accept('error', `${getTypeName(value.primitiveTypeKind())} cannot be converted to ${getTypeName(type)}.`, { node: expression });
    }

    return result;
}

function binaryOperationFunction<T, U>(left: Value<T>, right: Value<T>, feature: ast.OpBinary): Value<U> | undefined {

    switch (feature) {
        case '||': return left.logicalOr(right);
        case '&&': return left.logicalAnd(right);
        case '|': return left.or(right);
        case '&': return left.and(right);
        case '^': return left.xor(right);
        case '==': return left.equal(right);
        case '!=': return left.notEqual(right);
        case '<=': return left.lessEqual(right);
        case '>=': return left.greaterEqual(right);
        case '<': return left.less(right);
        case '>': return left.greater(right);
        case '+': return left.add(right);
        case '-': return left.subtract(right);
        case '/': return left.divide(right);
        case '*': return left.multiply(right);
        case '%': return left.remainder(right);
        case '<<': return left.shiftLeft(right);
        case '>>': return left.shiftRight(right);
    }

}

function binaryOperation<T>(expression: ast.BinaryOperation, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    const left = evaluate(expression.leftOperand, context, accept);
    const condition = expression.feature === '&&' || expression.feature === '||'
        ? left?.boolValue()?.getValue() : undefined;
    const unused = expression.feature === '&&' && condition === false
        || expression.feature === '||' && condition === true;
    const right = unused ? checkUnevaluatedExpression(expression.rightOperand, accept)
        : evaluate(expression.rightOperand, context, accept);
    if (!left || !right || !expression.feature) {
        return undefined;
    }

    return applyBinaryOperation(expression, left, right, accept);
}

/** Values used only to check operator compatibility, never to evaluate an unused branch. */
function typeValue(type: PTK): Value<unknown> | undefined {
    if (isIntegralType(type)) return new IntegralValue(1n, type);
    if (isFloatingType(type)) return new FloatValue(1, type);
    if (type === PTK.Bool) return new BoolValue(true);
    if (type === PTK.String8) return new StringValue('');
    if (type === PTK.Char8) return new CharValue('a');
    return undefined;
}

/** Check the complete branch, including nested logical operators, without following initializers. */
function checkUnevaluatedExpression(expression: ast.Expression | undefined, accept?: ValidationAcceptor): Value<unknown> | undefined {
    if (!expression) return undefined;
    if (ast.isNamedElementReference(expression) && ast.isConstant(expression.value?.ref)) {
        const constant = expression.value.ref;
        if (accept && !isConstantVisibleFrom(expression, constant)) {
            accept('error', 'The Constant is not visible.', { node: expression });
        }
        const type = constant.type?.ref;
        if (ast.isEnumeration(type)) return type.literal[0] ? new EnumerationLiteralValue(type.literal[0]) : undefined;
        return type ? typeValue(getPTK(type)) : undefined;
    }
    if (ast.isParenthesizedExpression(expression)) return checkUnevaluatedExpression(expression.expr, accept);
    if (ast.isBuiltInFunction(expression)) {
        const name = expression.name ?? '';
        const float32 = name.endsWith('f');
        const known = float32 ? builtInFloat32Functions.has(name as BuiltInFloat32Function)
            : builtInFloat64Functions.has(name as BuiltInFloat64Function);
        if (!known) {
            accept?.('error', `Unknown built-in function '${name}'.`, { node: expression, property: ast.BuiltInFunction.name });
            return undefined;
        }
        if (!expression.argument) {
            accept?.('error', 'Missing argument.', { node: expression, property: ast.BuiltInFunction.argument });
            return undefined;
        }
        const argument = checkUnevaluatedExpression(expression.argument, accept);
        const type = float32 ? PTK.Float32 : PTK.Float64;
        if (!argument) return undefined;
        if (!argument.floatValue(type)) {
            accept?.('error', `${getTypeName(argument.primitiveTypeKind())} cannot be converted to ${getTypeName(type)}.`, { node: expression.argument });
            return undefined;
        }
        return typeValue(type);
    }
    if (ast.isBuiltInConstant(expression)) {
        if (!expression.name || !builtInConstants.has(expression.name as BuiltInConstants)) {
            accept?.('error', `Unknown built-in constant '${expression.name}'.`, { node: expression, property: ast.BuiltInConstant.name });
            return undefined;
        }
        return typeValue(PTK.Float64);
    }
    let value: Value<unknown> | undefined;
    if (ast.isBinaryOperation(expression)) {
        const left = checkUnevaluatedExpression(expression.leftOperand, accept);
        const right = checkUnevaluatedExpression(expression.rightOperand, accept);
        if (left && right) value = applyBinaryOperation(expression, left, right, accept);
    } else if (ast.isUnaryOperation(expression)) {
        const operand = checkUnevaluatedExpression(expression.operand, accept);
        if (operand && expression.feature) {
            value = unaryOperationFunction(operand, expression.feature);
            if (!value) accept?.('error', `Unary operator '${expression.feature}' is not supported for operand of type '${PTK[operand.primitiveTypeKind()]}'.`, { node: expression });
        }
    } else {
        value = getValue(expression, accept);
    }
    // Reset every intermediate result too: e.g. the type of 1 / (1 - 1) is
    // checked with 1 / 1, without producing a value-dependent diagnostic.
    return value ? typeValue(value.primitiveTypeKind()) ?? value : undefined;
}

function applyBinaryOperation<T>(expression: ast.BinaryOperation, left: Value<unknown>, right: Value<unknown>, accept?: ValidationAcceptor): Value<T> | undefined {
    if (!expression.feature) return undefined;

    // Apply integral promotions to bool/small integers, then the usual arithmetic
    // conversions before the operator (including division and comparisons).
    if (left instanceof BoolValue && (right instanceof BoolValue || right instanceof IntegralValue)) {
        left = left.integralValue(PTK.Int32);
    }
    if (right instanceof BoolValue && left instanceof IntegralValue) {
        right = right.integralValue(PTK.Int32);
    }
    if (left instanceof IntegralValue && right instanceof IntegralValue) {
        const shift = expression.feature === '<<' || expression.feature === '>>';
        const type = left.promote(shift ? PTK.Int32 : right.type);
        left = new IntegralValue(left.value, type);
        right = new IntegralValue(right.value, shift ? right.promote(PTK.Int32) : type);
    }

    let result: Value<T> | undefined;
    try {
        if (left instanceof BoolValue) {
            if (right instanceof BoolValue) {
                result = binaryOperationFunction(left, right, expression.feature);
            }
            else if (right instanceof IntegralValue) {
                result = binaryOperationFunction(left.integralValue(right.primitiveTypeKind()), right, expression.feature);
            }
            else if (right instanceof FloatValue) {
                result = binaryOperationFunction(left.floatValue(right.primitiveTypeKind()), right, expression.feature);
            }
        }
        else if (left instanceof IntegralValue) {
            if (right instanceof BoolValue) {
                result = binaryOperationFunction(left, right.integralValue(left.primitiveTypeKind()), expression.feature);
            }
            else if (right instanceof IntegralValue) {
                result = binaryOperationFunction(left, right, expression.feature);
            }
            else if (right instanceof FloatValue) {
                result = binaryOperationFunction(left.floatValue(right.primitiveTypeKind()), right, expression.feature);
            }
        }
        else if (left instanceof FloatValue) {
            if (right instanceof BoolValue) {
                result = binaryOperationFunction(left, right.floatValue(left.primitiveTypeKind()), expression.feature);
            }
            else if (right instanceof IntegralValue) {
                result = binaryOperationFunction(left, right.floatValue(left.primitiveTypeKind()), expression.feature);
            }
            else if (right instanceof FloatValue) {
                result = binaryOperationFunction(left, right, expression.feature);
            }
        }
        if (accept && result === undefined) {
            accept('error', `Binary operator '${expression.feature}' is not supported for operands of type '${PTK[left.primitiveTypeKind()]}' and '${PTK[right.primitiveTypeKind()]}'.`,
                { node: expression });
        }
    }
    catch (error) {
        if (accept) {
            accept('error', error instanceof Error ? error.message : `${error}`, { node: expression });
        } else {
            console.warn(`Binary operation '${expression.feature}' failed:`, error);
        }
    }

    return result;
}

function unaryOperationFunction<T, U>(operand: Value<T>, feature: ast.OpUnary): Value<U> | undefined {

    switch (feature) {
        case '+': return operand.plus();
        case '-': return operand.negate();
        case '~': return operand.unaryComplement();
        case '!': return operand.not();
    }
}
function unaryOperation<T>(expression: ast.UnaryOperation, context: EvaluationContext, accept?: ValidationAcceptor): Value<T> | undefined {
    const operand = evaluate(expression.operand, context, accept);
    if (!operand || !expression.feature) {
        return undefined;
    }

    try {
        const result = unaryOperationFunction(operand, expression.feature);
        if (accept && result === undefined) {
            accept('error', `Unary operator '${expression.feature}' is not supported for operand of type '${PTK[operand.primitiveTypeKind()]}'.`, { node: expression });
        }
        return result;
    } catch (error) {
        accept?.('error', error instanceof Error ? error.message : `${error}`, { node: expression });
        return undefined;
    }
}
