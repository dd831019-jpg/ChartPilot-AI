/**
 * 本地多輪 AI Agent 執行引擎 ＋ Pine Script v6 自動編譯驗證閉環
 */

import { streamChatTurn } from './llm.js';
import { buildCopilotSystemPrompt, buildPineSystemPrompt, buildErrorFixPrompt } from './prompts.js';
import { COPILOT_TOOLS, PINE_TOOLS, createTurnToolExecutor, getToolLabel } from './tools.js';

const MAX_AGENT_ROUNDS = 8;

/**
 * 擷取回覆文字中的第一個 Pine Script 程式碼區塊
 */
export function extractPineBlock(markdownText) {
  if (!markdownText) return null;
  const re = /```(?:pine(?:-verified)?|pinescript)\s*\n([\s\S]*?)```/i;
  const m = re.exec(markdownText);
  if (m && m[1].includes('//@version')) {
    return {
      fullMatch: m[0],
      code: m[1].trim(),
    };
  }
  return null;
}

/**
 * 靜態快速檢查括號對稱與標頭完整度
 */
export function staticPineSanityCheck(code) {
  const trimmed = (code || '').trim();
  const errors = [];
  if (!/^\/\/@version=\d+/m.test(trimmed)) {
    errors.push({ line: 1, message: '缺少 //@version=6 版本宣告標頭' });
  }
  const countChar = (re) => (trimmed.match(re) || []).length;
  if (countChar(/\(/g) !== countChar(/\)/g)) {
    errors.push({ line: 0, message: '小括號 () 數量不對稱，程式碼可能被截斷或語法缺漏' });
  }
  if (countChar(/\[/g) !== countChar(/\]/g)) {
    errors.push({ line: 0, message: '中括號 [] 數量不對稱' });
  }
  return errors;
}

/**
 * 解析 TradingView pine-facade/translate_light 回傳的錯誤清單
 */
function parseFacadeErrors(checkRes) {
  if (!checkRes || checkRes.status === 'error') return null;
  const data = checkRes.result;
  if (!data || typeof data !== 'object') return null;
  const rawErrs = data.result?.errors || data.errors || [];
  if (Array.isArray(rawErrs) && rawErrs.length > 0) {
    return rawErrs.map((e) => ({
      line: e.start?.line || e.line || 0,
      message: e.message || String(e),
    }));
  }
  if (data.success === true) return [];
  return null;
}

/**
 * 執行完整的多輪 AI 對話與工具呼叫迴圈
 */
export async function runAgentTurn({
  endpoint,
  mode = 'copilot',
  chartContext = {},
  conversationHistory = [],
  confirmDestructive = true,
  autoVerifyPine = true,
  signal,
  execOnChart,
  onPhase,
  onThinkingDelta,
  onTextDelta,
  onReplaceText,
  onToolStart,
  onToolEnd,
  onRequestConfirm,
}) {
  const systemPrompt =
    mode === 'pine'
      ? buildPineSystemPrompt(chartContext)
      : buildCopilotSystemPrompt(chartContext);

  const tools = mode === 'pine' ? PINE_TOOLS : COPILOT_TOOLS;
  const executeTool = createTurnToolExecutor({
    execOnChart,
    confirmDestructive,
    onRequestConfirm,
  });

  // 複製工作對話歷史，保留最近 24 輪避免超出視窗
  const workingHistory = [...conversationHistory.slice(-24)];
  let accumulatedText = '';
  let accumulatedThinking = '';

  onPhase?.('思考規劃中');

  let finishedWithText = false;

  for (let round = 0; round < 10; round++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    // 若上一輪既有文字又有工具呼叫，在新一輪文字開始前補上換行分隔
    let addedRoundSeparator = false;
    const prevLen = accumulatedText.length;

    const turnResult = await streamChatTurn({
      endpoint,
      systemPrompt,
      history: workingHistory,
      tools,
      signal,
      onThinkingDelta: (delta) => {
        accumulatedThinking += delta;
        onThinkingDelta?.(delta);
      },
      onTextDelta: (delta) => {
        if (prevLen > 0 && !addedRoundSeparator && !accumulatedText.endsWith('\n\n')) {
          const sep = accumulatedText.endsWith('\n') ? '\n' : '\n\n';
          accumulatedText += sep;
          onTextDelta?.(sep);
          addedRoundSeparator = true;
        }
        accumulatedText += delta;
        onTextDelta?.(delta);
      },
    });

    const { text, toolCalls } = turnResult;

    // 若沒有任何工具呼叫，代表模型已完成回覆
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      workingHistory.push({ role: 'assistant', text });
      finishedWithText = true;
      break;
    }

    // 將模型的工具呼叫紀錄推進歷史
    workingHistory.push({
      role: 'assistant',
      text,
      toolCalls,
    });

    onPhase?.('操作圖表與讀取數據');
    const toolResults = [];

    for (const tc of toolCalls) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const label = getToolLabel(tc.name);
      onToolStart?.({ id: tc.id, name: tc.name, label, args: tc.args });

      const execOut = await executeTool(tc.name, tc.args || {});
      const status = execOut?.status === 'error' ? 'error' : 'ok';

      onToolEnd?.({
        id: tc.id,
        name: tc.name,
        label,
        status,
        result: execOut?.result,
      });

      toolResults.push({
        id: tc.id,
        name: tc.name,
        result: execOut?.result ?? { ok: status === 'ok' },
      });
    }

    workingHistory.push({
      role: 'tool_results',
      results: toolResults,
    });

    onPhase?.('整理分析結果');
  }

  // 若達到最大工具輪數上限仍尚未產生文字結論，強制執行最後一輪純文字總結
  if (!finishedWithText && !signal?.aborted) {
    onPhase?.('彙整最終分析報告');
    workingHistory.push({
      role: 'user',
      text: '請根據以上已執行的工具結果與圖表狀態，直接用繁體中文給出完整清楚的分析說明（若部分工具執行失敗，請誠實說明原因）。',
    });
    const prevLen = accumulatedText.length;
    let addedSep = false;
    await streamChatTurn({
      endpoint,
      systemPrompt,
      history: workingHistory,
      tools: [],
      signal,
      onThinkingDelta: (d) => {
        accumulatedThinking += d;
        onThinkingDelta?.(d);
      },
      onTextDelta: (d) => {
        if (prevLen > 0 && !addedSep && !accumulatedText.endsWith('\n\n')) {
          const sep = accumulatedText.endsWith('\n') ? '\n' : '\n\n';
          accumulatedText += sep;
          onTextDelta?.(sep);
          addedSep = true;
        }
        accumulatedText += d;
        onTextDelta?.(d);
      },
    });
  }

  // Pine Studio 自動編譯驗證與自我修復閉環
  if (mode === 'pine' && autoVerifyPine && !signal?.aborted) {
    const extracted = extractPineBlock(accumulatedText);
    if (extracted) {
      onPhase?.('驗證 Pine Script v6 編譯語法');
      let currentCode = extracted.code;
      let verified = false;

      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) break;
        const staticErrs = staticPineSanityCheck(currentCode);
        let compileErrors = staticErrs;

        if (compileErrors.length === 0) {
          const checkId = `verify_${Date.now()}_${attempt}`;
          onToolStart?.({
            id: checkId,
            name: 'pine_check',
            label: attempt === 0 ? '自動檢查 Pine 編譯語法' : '重新驗證修復後腳本',
          });
          const checkRes = await execOnChart('pine_check', { source: currentCode });
          const facadeErrs = parseFacadeErrors(checkRes);

          if (facadeErrs === null) {
            // 若使用者未登入 TradingView 或端點暫時無法連線，退回靜態檢查通過
            onToolEnd?.({ id: checkId, name: 'pine_check', status: 'ok' });
            break;
          }
          if (facadeErrs.length === 0) {
            onToolEnd?.({ id: checkId, name: 'pine_check', status: 'ok' });
            verified = true;
            break;
          }
          compileErrors = facadeErrs;
          onToolEnd?.({ id: checkId, name: 'pine_check', status: 'error' });
        }

        // 若有編譯錯誤且尚有重試次數，自動請同一個 API 模型修復錯誤
        onPhase?.(`偵測到 ${compileErrors.length} 個編譯錯誤，AI 自動修復中`);
        const fixPrompt = buildErrorFixPrompt(currentCode, compileErrors, 'all');
        const fixTurn = await streamChatTurn({
          endpoint,
          systemPrompt: '你是 Pine Script v6 編譯錯誤修復專家。請只輸出完整可編譯的 Pine Script 程式碼。',
          history: [{ role: 'user', text: fixPrompt }],
          tools: [],
          signal,
        });

        const fixedBlock = extractPineBlock(fixTurn.text);
        const candidate = fixedBlock
          ? fixedBlock.code
          : (fixTurn.text || '').trim().replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim();

        if (candidate && candidate.includes('//@version')) {
          currentCode = candidate;
          // 再跑一次最終驗證確認
          if (attempt === 1) {
            const finalCheck = await execOnChart('pine_check', { source: currentCode });
            const finalErrs = parseFacadeErrors(finalCheck);
            if (finalErrs && finalErrs.length === 0) verified = true;
          }
        } else {
          break;
        }
      }

      const fenceTag = verified ? '```pine-verified' : '```pine';
      const newBlock = `${fenceTag}\n${currentCode}\n\`\`\``;
      if (newBlock !== extracted.fullMatch) {
        accumulatedText = accumulatedText.replace(extracted.fullMatch, newBlock);
        onReplaceText?.(accumulatedText);
      }
    }
  }

  onPhase?.('完成');
  return {
    text: accumulatedText,
    thinking: accumulatedThinking,
  };
}
