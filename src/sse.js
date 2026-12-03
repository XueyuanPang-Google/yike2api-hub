/** Parse a `text/event-stream` body into { event, data } records. */
export async function* sseEvents(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const parsed = parseBlock(block);
      if (parsed) yield parsed;
    }
  }
  buffer += decoder.decode().replace(/\r\n/g, '\n');
  const parsed = parseBlock(buffer);
  if (parsed) yield parsed;
}

/** Detect an upstream error event inside an SSE payload (e.g. `event:proxy_error`). */
export function parseSseError(text) {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const value = JSON.parse(data);
      if (value?.error) {
        return {
          message: value.error.message || value.error.code || '上游流式调用失败',
          code: value.error.code || 'YIKE_UPSTREAM_ERROR',
        };
      }
    } catch {
      /* not a JSON data line */
    }
  }
  return null;
}

function parseBlock(block) {
  if (!block.trim()) return null;
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    // comments (`: keep-alive`) and unknown fields are ignored
  }
  if (!data.length) return null;
  return { event, data: data.join('\n') };
}
