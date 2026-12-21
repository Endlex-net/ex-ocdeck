import type { StreamParser } from '@codemirror/language';
import { Tag, tags } from '@lezer/highlight';

/** 自定义参数 tag：仅用于样式路由，识别规则仍沿用下方 isNamedParameter。 */
export const goParameterTag = Tag.define();
/** interface 声明独立于普通类型引用，供 DEFAULT_INTERFACE_NAME 绿斜体路由。 */
export const goInterfaceTypeTag = Tag.define();

type FuncPhase = 'none' | 'afterFunc' | 'receiver' | 'afterReceiver' | 'afterName' | 'params' | 'signatureDone';

type GoDarculaState = Record<string, unknown> & {
  darculaFuncPhase: FuncPhase;
  darculaReceiverDepth: number;
  darculaLocals: string[];
  darculaParameters: string[];
  darculaFunctions: string[];
  darculaTypes: string[];
  darculaImportDepth: number;
  darculaAfterImport: boolean;
  darculaAfterType: boolean;
};

const FUNCTION_TOKEN = 'darculaFunction';
const LOCAL_TOKEN = 'darculaLocal';
const PARAMETER_TOKEN = 'darculaParameter';
const CONTROL_KEYWORD_TOKEN = 'darculaControlKeyword';
const INTERFACE_TYPE_TOKEN = 'darculaInterfaceType';
const identifier = /^[A-Za-z_][\w$]*$/;

const CONTROL_KEYWORDS = new Set([
  'if', 'else', 'return', 'for', 'range', 'switch', 'case', 'default',
  'defer', 'go', 'var', 'break', 'continue', 'fallthrough', 'goto', 'select',
]);
const BUILTIN_TYPE_KEYWORDS = new Set([
  'bool', 'byte', 'complex64', 'complex128', 'float32', 'float64',
  'int8', 'int16', 'int32', 'int64', 'string', 'uint8', 'uint16', 'uint32',
  'uint64', 'int', 'uint', 'uintptr', 'error', 'rune', 'any', 'comparable',
]);

function addUnique(list: string[], value: string) {
  if (!list.includes(value)) list.push(value);
}

/** `patterns, err :=`、`if _, err :=` 等短声明；仅取当前分号语句的 LHS。 */
function isShortDeclaration(stream: Parameters<StreamParser<unknown>['token']>[0], text: string): boolean {
  if (text === '_') return false;
  const line = stream.string;
  const assignment = line.indexOf(':=', stream.pos);
  if (assignment < 0) return false;
  const beforeAssignment = line.slice(0, assignment);
  const statement = beforeAssignment.slice(beforeAssignment.lastIndexOf(';') + 1);
  const lhs = statement.replace(/^\s*(?:if|for|switch)\s+/, '').trim();
  const names = lhs.split(',').map((name) => name.trim());
  return names.includes(text) && names.every((name) => identifier.test(name));
}

/** Go 参数名在命名参数列表的 `(` 或 `,` 后；点号后续是包名，不按参数处理。 */
function isNamedParameter(stream: Parameters<StreamParser<unknown>['token']>[0], text: string): boolean {
  if (text === '_' || !/^[a-z_]/.test(text)) return false;
  const before = stream.string.slice(0, stream.start);
  const after = stream.string.slice(stream.pos);
  return /(?:\(|,)\s*$/.test(before) && !/^\s*\./.test(after);
}

function isVarDeclaration(stream: Parameters<StreamParser<unknown>['token']>[0], text: string): boolean {
  if (text === '_') return false;
  const before = stream.string.slice(0, stream.start);
  return /\bvar\s+(?:[A-Za-z_][\w$]*\s*,\s*)*$/.test(before);
}

function isVarType(stream: Parameters<StreamParser<unknown>['token']>[0]): boolean {
  const before = stream.string.slice(0, stream.start);
  return /\bvar\s+(?:[A-Za-z_][\w$]*\s*,\s*)*[A-Za-z_][\w$]*\s+$/.test(before);
}

/**
 * 在 Go legacy parser 上补 Material Deep Ocean 所需的轻量词法语义；非完整 Go 语义分析。
 *
 * - 声明与调用函数：标准 def / tags.function(variableName)。
 * - receiver、命名参数：自定义 parameter tag；var / := 局部变量：tags.local(variableName)。
 * - 控制流关键字、声明关键字与内建类型只做 token 样式路由，不改变原 parser 的识别。
 * - 签名内大写类型、var 类型、复合字面量类型：typeName；识别过的类型可跨行复用。
 *
 * 词法边界：类型转换与函数调用都呈 `Name(`，同名字段/类型与跨作用域同名变量
 * 不能完美区分；未命名参数只使用大小写/点号启发式。这些场景需语法树类型信息或 LSP。
 * 状态仅包含可浅拷贝的字符串、数字与数组，兼容 StreamLanguage 增量解析。
 */
export function withDarculaGoHighlighting(
  parser: StreamParser<unknown>,
): StreamParser<GoDarculaState> {
  const go = parser as StreamParser<GoDarculaState>;

  return {
    ...go,
    tokenTable: {
      ...go.tokenTable,
      [FUNCTION_TOKEN]: tags.function(tags.variableName),
      [LOCAL_TOKEN]: tags.local(tags.variableName),
      [PARAMETER_TOKEN]: goParameterTag,
      [CONTROL_KEYWORD_TOKEN]: tags.controlKeyword,
      [INTERFACE_TYPE_TOKEN]: goInterfaceTypeTag,
    },
    startState(indentUnit: number): GoDarculaState {
      return {
        ...go.startState!(indentUnit),
        darculaFuncPhase: 'none',
        darculaReceiverDepth: 0,
        darculaLocals: [],
        darculaParameters: [],
        darculaFunctions: [],
        darculaTypes: [],
        darculaImportDepth: 0,
        darculaAfterImport: false,
        darculaAfterType: false,
      };
    },
    token(stream, state) {
      const style = go.token(stream, state);
      const text = stream.current();
      const phase = state.darculaFuncPhase;
      const after = stream.string.slice(stream.pos);
      const before = stream.string.slice(0, stream.start);

      if (style === 'keyword' && text === 'import') {
        state.darculaAfterImport = true;
        return style;
      }

      if (style === 'keyword' && text === 'type') {
        state.darculaAfterType = true;
        return style;
      }

      if (style === 'keyword' && text === 'func') {
        state.darculaFuncPhase = 'afterFunc';
        state.darculaReceiverDepth = 0;
        return style;
      }

      // 空白与注释不改变声明状态；块注释跨行时也保留后续声明识别。
      if (/^\s*$/.test(text) || style === 'comment') return style;

      // `type X struct` 使用 DEFAULT_CLASS_NAME；interface 声明沿用接口绿斜体。
      // 该词法上下文同时给 LSP 叠加层提供声明边界，避免引用色覆盖声明色。
      if (state.darculaAfterType) {
        state.darculaAfterType = false;
        if (style === 'variable') {
          addUnique(state.darculaTypes, text);
          return /^\s+interface\b/.test(after) ? INTERFACE_TYPE_TOKEN : 'className';
        }
      }

      // import 别名只可能位于路径字符串之前；字符串始终由原 parser 作为整体 string 返回。
      if (state.darculaAfterImport && text === '(') {
        state.darculaImportDepth = 1;
        state.darculaAfterImport = false;
        return style;
      }
      if (state.darculaImportDepth > 0 && text === ')') {
        state.darculaImportDepth = 0;
        return style;
      }
      if (
        (state.darculaImportDepth > 0 || state.darculaAfterImport) &&
        (style === 'variable' || text === '.' || text === '_') &&
        /^\s*"/.test(after)
      ) {
        return 'namespace';
      }
      if (state.darculaAfterImport && style === 'string') state.darculaAfterImport = false;

      if (phase === 'afterFunc') {
        if (text === '(') {
          state.darculaFuncPhase = 'receiver';
          state.darculaReceiverDepth = 1;
          return style;
        }
        if (style === 'variable') {
          state.darculaFuncPhase = 'afterName';
          addUnique(state.darculaFunctions, text);
          return 'def';
        }
        state.darculaFuncPhase = 'none';
        return style;
      }

      if (phase === 'afterName') {
        if (text === '(') {
          state.darculaFuncPhase = 'params';
          state.darculaReceiverDepth = 1;
        } else {
          state.darculaFuncPhase = 'signatureDone';
        }
        return style;
      }

      if (phase === 'receiver' || phase === 'params') {
        if (text === '(') state.darculaReceiverDepth += 1;
        if (text === ')') {
          state.darculaReceiverDepth -= 1;
          if (state.darculaReceiverDepth === 0) {
            state.darculaFuncPhase = phase === 'receiver' ? 'afterReceiver' : 'signatureDone';
          }
        }
        // 不 return：括号内的参数、receiver 与类型继续走下方词法分类。
      }

      if (phase === 'afterReceiver' && text !== '(' && text !== ')') {
        state.darculaFuncPhase = 'signatureDone';
        if (style === 'variable' && /^\s*\(/.test(after)) {
          state.darculaFuncPhase = 'afterName';
          addUnique(state.darculaFunctions, text);
          return 'def';
        }
        // 匿名函数在此处继续解析返回类型，而非误标为方法声明。
      }

      if ((phase === 'signatureDone' || phase === 'afterReceiver') && text === '{') {
        state.darculaFuncPhase = 'none';
        return style;
      }

      if (style === 'keyword') {
        // 仅做样式路由：内建类型按 GO_BUILTIN_TYPE_REFERENCE 上色，流程关键字与声明关键字分流。
        if (BUILTIN_TYPE_KEYWORDS.has(text)) return 'type';
        if (CONTROL_KEYWORDS.has(text)) return CONTROL_KEYWORD_TOKEN;
        return style;
      }

      if (style !== 'variable') return style;

      // 调用优先于局部变量/类型：局部函数变量也可调用；`Type(x)` 转换是已知误差边界。
      if (/^\s*\(/.test(after)) {
        addUnique(state.darculaFunctions, text);
        return FUNCTION_TOKEN;
      }
      if (state.darculaFunctions.includes(text)) return FUNCTION_TOKEN;

      // 复合字面量提供比局部变量更直接的类型证据。
      if (/^\s*\{/.test(after)) {
        addUnique(state.darculaTypes, text);
        return 'type';
      }

      const inSignature = phase === 'receiver' || phase === 'params' || phase === 'afterReceiver' || phase === 'signatureDone';
      const declaresParameter = inSignature && isNamedParameter(stream, text);
      const declaresLocal = !declaresParameter && (isVarDeclaration(stream, text) || isShortDeclaration(stream, text));
      if (declaresParameter) addUnique(state.darculaParameters, text);
      if (declaresLocal) addUnique(state.darculaLocals, text);
      if (declaresParameter || (state.darculaParameters.includes(text) && !/\.\s*$/.test(before))) {
        return PARAMETER_TOKEN;
      }
      if (declaresLocal || (state.darculaLocals.includes(text) && !/\.\s*$/.test(before))) {
        return LOCAL_TOKEN;
      }

      if (isVarType(stream) || (inSignature && /^[A-Z]/.test(text)) || state.darculaTypes.includes(text)) {
        addUnique(state.darculaTypes, text);
        return 'type';
      }

      return style;
    },
  };
}
