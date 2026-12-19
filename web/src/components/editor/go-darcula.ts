import type { StreamParser } from '@codemirror/language';
import { tags } from '@lezer/highlight';

type FuncPhase = 'none' | 'afterFunc' | 'receiver' | 'afterReceiver' | 'afterName' | 'params' | 'signatureDone';

type GoDarculaState = Record<string, unknown> & {
  darculaFuncPhase: FuncPhase;
  darculaReceiverDepth: number;
  darculaLocals: string[];
  darculaFunctions: string[];
  darculaTypes: string[];
};

const FUNCTION_TOKEN = 'darculaFunction';
const LOCAL_TOKEN = 'darculaLocal';
const identifier = /^[A-Za-z_][\w$]*$/;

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
 * 在 Go legacy parser 上补 Darcula 所需的轻量词法语义；非完整 Go 语义分析。
 *
 * - 声明与调用函数：标准 def / tags.function(variableName)。
 * - receiver、命名参数、var / := 局部变量：tags.local(variableName)，声明后同名使用同步。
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
    },
    startState(indentUnit: number): GoDarculaState {
      return {
        ...go.startState!(indentUnit),
        darculaFuncPhase: 'none',
        darculaReceiverDepth: 0,
        darculaLocals: [],
        darculaFunctions: [],
        darculaTypes: [],
      };
    },
    token(stream, state) {
      const style = go.token(stream, state);
      const text = stream.current();
      const phase = state.darculaFuncPhase;
      const after = stream.string.slice(stream.pos);
      const before = stream.string.slice(0, stream.start);

      if (style === 'keyword' && text === 'func') {
        state.darculaFuncPhase = 'afterFunc';
        state.darculaReceiverDepth = 0;
        return style;
      }

      // 空白与注释不改变声明状态；块注释跨行时也保留后续声明识别。
      if (/^\s*$/.test(text) || style === 'comment') return style;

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
      const declaresLocal =
        (inSignature && isNamedParameter(stream, text)) ||
        isVarDeclaration(stream, text) ||
        isShortDeclaration(stream, text);
      if (declaresLocal) addUnique(state.darculaLocals, text);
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
