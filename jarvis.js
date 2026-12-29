const { GoogleGenAI, Type } = require('@google/genai');

const MODEL_MAP = {
  'Gemini 3.8 Flash': 'gemini-3.8-flash',
  'Gemini 4 Hydrogen': 'gemini-4-hydrogen'
};

const OPENROUTER_MODELS = {
  'Nemotron 3 Ultra': 'nvidia/nemotron-3-ultra-550b-a55b:free'
};

const OPENROUTER_FALLBACKS = {
  'nvidia/nemotron-3-ultra-550b-a55b:free': [
    'nvidia/nemotron-3.5-lightning:free',
    'z-ai/glm-5.3:free',
    'prime-intellect/intellect-4:free',
    'openrouter/free'
  ]
};

const FALLBACK_MODELS = {
  'gemini-3.8-flash': ['gemini-2.5-flash'],
  'gemini-4-hydrogen': ['gemini-2.5-pro', 'gemini-2.5-flash']
};

const SYSTEM_INSTRUCTION =
  'You are Aevora, an embedded AI assistant inside the Kutka spatial web browser. ' +
  'Be sharp, concise, technical, and directly helpful. When active page context is provided, use it naturally.';

const FUNCTION_DECLARATIONS = [
  {
    name: 'open_tab',
    description: 'Open a website URL in a new browser tab.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: 'The URL or domain to open in the new tab (e.g. https://github.com or youtube.com).'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'search_web',
    description: 'Search the web on Google in a new browser tab.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'The search query string.'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'close_current_tab',
    description: 'Close the currently active browser tab.',
    parameters: {
      type: Type.OBJECT,
      properties: {}
    }
  }
];

const OPENROUTER_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'open_tab',
      description: 'Open a website URL in a new browser tab.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL or domain to open in the new tab (e.g. https://github.com or youtube.com).'
          }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the web on Google in a new browser tab.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query string.'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'close_current_tab',
      description: 'Close the currently active browser tab.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  }
];

function cleanDomain(url) {
  if (!url) return '';
  if (url.startsWith('kutka://') || url.startsWith('aether://')) return url;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'kutka://start';
  if (/^(https?|kutka|aether):\/\//i.test(s)) return s;
  if (s.includes('.') && !s.includes(' ')) return 'https://' + s;
  return 'https://www.google.com/search?q=' + encodeURIComponent(s);
}

function formatGeminiError(err) {
  const msg = err?.message || String(err || 'Unknown error');
  if (/API_KEY_INVALID|API key not valid|401|403/i.test(msg)) {
    return 'Invalid Gemini API key. Check GEMINI_API_KEY in .env or update it in Aevora Settings (⚙).';
  }
  if (/429|quota|RESOURCE_EXHAUSTED|rate/i.test(msg)) {
    return 'Gemini API rate limit or quota exceeded. Please wait a moment or switch models.';
  }
  if (/503|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
    return 'Gemini is temporarily experiencing high demand (503). Try again in a few seconds or click the model badge above to switch to Nemotron 3 Ultra.';
  }
  if (/404|not found|not supported/i.test(msg)) {
    return `Selected Gemini model is unavailable for this API key (${msg}). Try switching models or updating jarvis.js.`;
  }
  return `Aevora error: ${msg}`;
}

function formatOpenRouterError(status, bodyText) {
  let detail = bodyText || '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || parsed?.message || detail;
  } catch {}
  if (status === 401 || status === 403) {
    return 'Invalid OpenRouter API key. Check OPENROUTER_API_KEY in .env or update it in Aevora Settings (⚙).';
  }
  if (status === 429) {
    return `OpenRouter rate limit reached: ${detail || 'Please wait a moment and try again.'}`;
  }
  if (status === 503 || status === 502) {
    return `OpenRouter upstream model is temporarily busy (${status}). Please try again shortly.`;
  }
  return `OpenRouter error (${status}): ${detail || 'Request failed.'}`;
}

class JarvisService {
  constructor({ getApiKey, getOpenRouterApiKey, tabManager, sendToRenderer, isInternalUrl, canReadTab }) {
    this.getApiKey = getApiKey;
    this.getOpenRouterApiKey = getOpenRouterApiKey;
    this.tabManager = tabManager;
    this.sendToRenderer = sendToRenderer;
    this.isInternalUrl = isInternalUrl;
    this.canReadTab = canReadTab;
    this.history = [];
  }

  async extractActiveTabContext() {
    const tab = this.tabManager.getActiveTab();
    if (!tab) return null;

    if (this.canReadTab && !this.canReadTab(tab)) {
      return {
        blocked: true,
        title: tab.title,
        url: tab.url,
        text: ''
      };
    }

    if (this.isInternalUrl(tab.url)) {
      return {
        title: tab.title,
        url: tab.url,
        text: `Internal Kutka page (${tab.title} at ${tab.url}).`
      };
    }

    try {
      const ctx = await tab.view.webContents.executeJavaScript(`(() => ({
        title: document.title || '',
        url: location.href || '',
        text: document.body ? document.body.innerText.slice(0, 15000) : ''
      }))()`, true);
      return ctx;
    } catch {
      return {
        title: tab.title,
        url: tab.url,
        text: ''
      };
    }
  }

  executeToolCall(call) {
    const name = call.name;
    const args = call.args || {};

    if (name === 'open_tab') {
      const url = normalizeUrl(args.url || 'kutka://start');
      const created = this.tabManager.createTab(url, null, true);
      return {
        toolResult: { ok: true, tabId: created.id, url },
        chip: { label: `⚡ Opened Tab · ${cleanDomain(url)}`, url }
      };
    }

    if (name === 'search_web') {
      const query = String(args.query || '').trim();
      const url = 'https://www.google.com/search?q=' + encodeURIComponent(query);
      const created = this.tabManager.createTab(url, null, true);
      return {
        toolResult: { ok: true, tabId: created.id, query, url },
        chip: { label: `⚡ Searched · ${query}`, url }
      };
    }

    if (name === 'close_current_tab') {
      const active = this.tabManager.getActiveTab();
      const title = active ? active.title : 'Current Tab';
      if (active) this.tabManager.closeTab(active.id);
      return {
        toolResult: { ok: true, closedTitle: title },
        chip: { label: `⚡ Closed Tab · ${title}`, url: '' }
      };
    }

    return {
      toolResult: { ok: false, error: `Unknown tool: ${name}` },
      chip: null
    };
  }

  _pushHistory(userText, assistantText) {
    this.history.push(
      { role: 'user', text: userText },
      { role: 'assistant', text: assistantText || 'Done.' }
    );
    if (this.history.length > 20) {
      this.history = this.history.slice(-20);
    }
  }

  _geminiHistory() {
    return this.history.slice(-10).map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }]
    }));
  }

  _openRouterHistory() {
    return this.history.slice(-10).map(m => ({
      role: m.role,
      content: m.text
    }));
  }

  async _runGeminiTurnLoop({ requestId, turnContents, modelId, historyLabel }) {
    const apiKey = (this.getApiKey?.() || '').trim();
    if (!apiKey || apiKey === 'paste_your_key_here' || apiKey === 'YOUR_API_KEY_HERE') {
      this.sendToRenderer('jarvis:stream-error', {
        requestId,
        error: 'GEMINI_API_KEY is missing. Add it to .env or open Aevora Settings (⚙) to save your Google AI Studio key.'
      });
      return;
    }

    const ai = new GoogleGenAI({ apiKey });

    const runWithModel = async (activeModel, tracker) => {
      let finalAssistantText = '';
      let announcedModel = false;

      for (let step = 0; step < 5; step++) {
        const stream = await ai.models.generateContentStream({
          model: activeModel,
          contents: turnContents,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }]
          }
        });

        let stepText = '';
        const functionCalls = [];

        for await (const chunk of stream) {
          if (!announcedModel) {
            announcedModel = true;
            this.sendToRenderer('jarvis:model-used', {
              requestId,
              provider: 'gemini',
              requestedModel: modelId,
              activeModel,
              fallbackUsed: activeModel !== modelId
            });
          }
          if (chunk.text) {
            tracker.emitted = true;
            stepText += chunk.text;
            finalAssistantText += chunk.text;
            this.sendToRenderer('jarvis:stream-chunk', { requestId, text: chunk.text });
          }
          if (Array.isArray(chunk.functionCalls) && chunk.functionCalls.length > 0) {
            functionCalls.push(...chunk.functionCalls);
          }
        }

        if (functionCalls.length === 0) {
          break;
        }

        tracker.emitted = true;
        const modelParts = [];
        if (stepText) modelParts.push({ text: stepText });
        for (const fc of functionCalls) {
          modelParts.push({ functionCall: { name: fc.name, args: fc.args || {} } });
        }
        turnContents.push({ role: 'model', parts: modelParts });

        const responseParts = [];
        for (const fc of functionCalls) {
          const { toolResult, chip } = this.executeToolCall(fc);
          if (chip) {
            this.sendToRenderer('jarvis:action-chip', { requestId, ...chip });
          }
          responseParts.push({
            functionResponse: {
              name: fc.name,
              response: toolResult
            }
          });
        }
        turnContents.push({ role: 'user', parts: responseParts });
      }

      return finalAssistantText;
    };

    try {
      const candidates = [modelId, ...(FALLBACK_MODELS[modelId] || [])];
      let finalAssistantText = '';
      let lastErr = null;

      for (let i = 0; i < candidates.length; i++) {
        const tracker = { emitted: false };
        try {
          finalAssistantText = await runWithModel(candidates[i], tracker);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const msg = err?.message || String(err || '');
          const canRetry = !tracker.emitted && i < candidates.length - 1 &&
            /404|not found|not supported|503|UNAVAILABLE|high demand|overloaded/i.test(msg);
          if (!canRetry) throw err;
        }
      }
      if (lastErr) throw lastErr;

      this._pushHistory(historyLabel, finalAssistantText);
      this.sendToRenderer('jarvis:stream-done', { requestId });
    } catch (err) {
      this.sendToRenderer('jarvis:stream-error', {
        requestId,
        error: formatGeminiError(err)
      });
    }
  }

  async _runOpenRouterTurnLoop({ requestId, userMessage, modelId, historyLabel }) {
    const apiKey = (this.getOpenRouterApiKey?.() || '').trim();
    if (!apiKey || apiKey === 'YOUR_OPENROUTER_API_KEY_HERE') {
      this.sendToRenderer('jarvis:stream-error', {
        requestId,
        error: 'OPENROUTER_API_KEY is missing. Add it to .env or open Aevora Settings (⚙) to save your OpenRouter key (sk-or-v1-...).'
      });
      return;
    }

    const runWithOpenRouterModel = async (activeModel, tracker) => {
      const messages = [
        { role: 'system', content: SYSTEM_INSTRUCTION },
        ...this._openRouterHistory(),
        { role: 'user', content: userMessage }
      ];
      let finalAssistantText = '';
      let announcedModel = false;

      for (let step = 0; step < 5; step++) {
        const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            'HTTP-Referer': 'https://kutka.dev',
            'X-Title': 'Kutka Browser'
          },
          body: JSON.stringify({
            model: activeModel,
            stream: true,
            messages,
            tools: OPENROUTER_TOOLS,
            tool_choice: 'auto'
          })
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          const err = new Error(formatOpenRouterError(res.status, errBody));
          err.statusCode = res.status;
          throw err;
        }

        if (!announcedModel) {
          announcedModel = true;
          this.sendToRenderer('jarvis:model-used', {
            requestId,
            provider: 'openrouter',
            requestedModel: modelId,
            activeModel,
            fallbackUsed: activeModel !== modelId
          });
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let stepText = '';
        let reasoningDetails = null;
        const toolCallsMap = new Map();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || !line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;

            let parsed = null;
            try {
              parsed = JSON.parse(payload);
            } catch {
              continue;
            }

            if (parsed?.error) {
              const errStatus = Number(parsed.error.code) || 502;
              const err = new Error(formatOpenRouterError(errStatus, JSON.stringify(parsed)));
              err.statusCode = errStatus;
              throw err;
            }

            const choice = parsed?.choices?.[0];
            const delta = choice?.delta;
            if (!delta) continue;

            if (delta.content) {
              tracker.emitted = true;
              stepText += delta.content;
              finalAssistantText += delta.content;
              this.sendToRenderer('jarvis:stream-chunk', { requestId, text: delta.content });
            }

            if (delta.reasoning_details) {
              reasoningDetails = delta.reasoning_details;
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                const existing = toolCallsMap.get(idx) || {
                  id: tc.id || `call_${Date.now()}_${idx}`,
                  type: 'function',
                  function: { name: '', arguments: '' }
                };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.function.name += tc.function.name;
                if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
                toolCallsMap.set(idx, existing);
              }
            }
          }
        }

        const toolCalls = Array.from(toolCallsMap.values());
        if (toolCalls.length === 0) {
          break;
        }

        tracker.emitted = true;
        const assistantMsg = {
          role: 'assistant',
          content: stepText || null,
          tool_calls: toolCalls
        };
        if (reasoningDetails) assistantMsg.reasoning_details = reasoningDetails;
        messages.push(assistantMsg);

        for (const tc of toolCalls) {
          let parsedArgs = {};
          try {
            parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {}
          const { toolResult, chip } = this.executeToolCall({
            name: tc.function.name,
            args: parsedArgs
          });
          if (chip) {
            this.sendToRenderer('jarvis:action-chip', { requestId, ...chip });
          }
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(toolResult)
          });
        }
      }

      return finalAssistantText;
    };

    try {
      const candidates = [modelId, ...(OPENROUTER_FALLBACKS[modelId] || [])];
      let finalAssistantText = '';
      let lastErr = null;

      for (let i = 0; i < candidates.length; i++) {
        const tracker = { emitted: false };
        try {
          finalAssistantText = await runWithOpenRouterModel(candidates[i], tracker);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const status = err?.statusCode || 0;
          const msg = err?.message || String(err || '');
          const retryable = !tracker.emitted && i < candidates.length - 1 &&
            ([404, 429, 502, 503].includes(status) || /404|429|502|503|Provider returned error|rate/i.test(msg));
          if (!retryable) throw err;
        }
      }
      if (lastErr) throw lastErr;

      this._pushHistory(historyLabel, finalAssistantText);
      this.sendToRenderer('jarvis:stream-done', { requestId });
    } catch (err) {
      this.sendToRenderer('jarvis:stream-error', {
        requestId,
        error: err?.statusCode ? err.message : `OpenRouter error: ${err?.message || String(err)}`
      });
    }
  }

  async _buildPageContextText(readActiveTab) {
    if (!readActiveTab) return '';
    const ctx = await this.extractActiveTabContext();
    if (!ctx) return '';
    if (ctx.blocked) {
      return `\n\n[Active Browser Tab Context Blocked]\nPage reading is blocked for ${cleanDomain(ctx.url)} by Kutka Privacy Guardrails. Do not claim to have read the page.`;
    }
    return (
      `\n\n[Active Browser Tab Context]\nTitle: ${ctx.title}\nURL: ${ctx.url}\n` +
      (ctx.text ? `Page Text (truncated):\n${ctx.text}` : '(No readable body text)')
    );
  }

  async handlePrompt({ requestId, prompt, model: uiModel, readActiveTab }) {
    const pageContextText = await this._buildPageContextText(readActiveTab);
    const userMessage = `${prompt}${pageContextText}`;

    if (OPENROUTER_MODELS[uiModel]) {
      await this._runOpenRouterTurnLoop({
        requestId,
        userMessage,
        modelId: OPENROUTER_MODELS[uiModel],
        historyLabel: prompt
      });
      return;
    }

    const modelId = MODEL_MAP[uiModel] || 'gemini-3.8-flash';
    const turnContents = [
      ...this._geminiHistory(),
      { role: 'user', parts: [{ text: userMessage }] }
    ];
    await this._runGeminiTurnLoop({ requestId, turnContents, modelId, historyLabel: prompt });
  }

  async handleAudioPrompt({ requestId, audioBase64, mimeType, model: uiModel, readActiveTab }) {
    const modelId = MODEL_MAP[uiModel] || 'gemini-3.8-flash';
    const pageContextText = await this._buildPageContextText(readActiveTab);
    const parts = [
      {
        inlineData: {
          mimeType: mimeType || 'audio/webm',
          data: audioBase64
        }
      },
      {
        text:
          'Listen to the user voice command or question and respond concisely. ' +
          'If they ask to open a website, search the web, or close a tab, use your browser tools.' +
          pageContextText
      }
    ];
    const turnContents = [
      ...this._geminiHistory(),
      { role: 'user', parts }
    ];
    await this._runGeminiTurnLoop({ requestId, turnContents, modelId, historyLabel: '[Voice command]' });
  }
}

module.exports = { JarvisService };
