import { randomUUID } from 'node:crypto';

/** Merge OpenAI chat.completion.chunk events into one chat.completion object. */
export async function aggregateChat(events, fallbackModel = '') {
  let id = '';
  let model = fallbackModel;
  let created = 0;
  let usage = null;
  let finishReason = null;
  let content = '';
  let reasoning = '';
  const toolCalls = new Map();

  for await (const { data } of events) {
    if (data === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.error) {
      const error = new Error(chunk.error.message || chunk.error.code || '上游流式调用失败');
      error.code = chunk.error.code || 'YIKE_UPSTREAM_ERROR';
      throw error;
    }
    if (chunk.id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (chunk.created) created = chunk.created;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
    if (Array.isArray(delta.tool_calls)) {
      for (const toolCall of delta.tool_calls) {
        const index = toolCall.index ?? 0;
        const current = toolCalls.get(index) || {
          id: '',
          type: 'function',
          function: { name: '', arguments: '' },
        };
        if (toolCall.id) current.id = toolCall.id;
        if (toolCall.type) current.type = toolCall.type;
        if (toolCall.function?.name) current.function.name += toolCall.function.name;
        if (toolCall.function?.arguments) current.function.arguments += toolCall.function.arguments;
        toolCalls.set(index, current);
      }
    }
  }

  const message = {
    role: 'assistant',
    content: content || (toolCalls.size ? null : ''),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size) {
    message.tool_calls = [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value);
  }

  const result = {
    id: id || `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: finishReason || (toolCalls.size ? 'tool_calls' : 'stop'),
      },
    ],
  };
  if (usage) result.usage = usage;
  return result;
}

/** Extract the final `response.completed` payload from a Responses SSE stream. */
export async function aggregateResponses(events) {
  let completed = null;
  for await (const { data } of events) {
    if (!data || data === '[DONE]') continue;
    let value;
    try {
      value = JSON.parse(data);
    } catch {
      continue;
    }
    if (value.type === 'error' || value.error) {
      const error = new Error(value.error?.message || value.message || '上游流式调用失败');
      error.code = value.error?.code || value.code || 'YIKE_UPSTREAM_ERROR';
      throw error;
    }
    if (value.type === 'response.completed' && value.response) completed = value.response;
    else if (value.type === 'response.failed' && value.response) {
      const error = new Error(value.response.error?.message || '上游响应失败');
      error.code = value.response.error?.code || 'YIKE_UPSTREAM_ERROR';
      throw error;
    }
  }
  if (!completed) {
    const error = new Error('上游没有返回 response.completed 事件');
    error.code = 'YIKE_BAD_STREAM';
    throw error;
  }
  return completed;
}
