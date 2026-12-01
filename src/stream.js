function openModelStream(res, headers) {
  if (!res.headersSent) res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
}

export function keepModelStreamAlive(res, headers, interval, signal) {
  const timer = setInterval(() => {
    if (signal.aborted || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    openModelStream(res, headers);
    res.write(': keep-alive\n\n');
  }, interval);
  timer.unref();
  const stop = () => clearInterval(timer);
  res.once('finish', stop);
  res.once('close', stop);
}

export function writeModelStreamError(res, protocol, error) {
  if (protocol === 'chat') return res.end('data: ' + JSON.stringify({ error }) + '\n\ndata: [DONE]\n\n');
  const body = protocol === 'messages' ? { type: 'error', error } : {
    type: 'error', sequence_number: 0, code: error.type, message: error.message, param: null,
  };
  return res.end('event: error\ndata: ' + JSON.stringify(body) + '\n\n');
}

export function writeModelStream(res, protocol, original, reply, headers = {}) {
  openModelStream(res, headers);
  let sequence = 0;
  const event = (type, value) => {
    const data = protocol === 'responses' ? { type, sequence_number: sequence++, ...value } : { type, ...value };
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (protocol === 'chat') {
    const { id, created, model, system_fingerprint, service_tier } = reply;
    const chunk = (choices, usage) => res.write(`data: ${JSON.stringify({
      id, object: 'chat.completion.chunk', created, model, system_fingerprint, service_tier, choices, usage,
    })}\n\n`);
    for (const choice of reply.choices ?? []) {
      const { role, tool_calls, ...delta } = choice.message ?? {};
      const index = choice.index ?? 0;
      chunk([{ index, delta: { role: role ?? 'assistant' }, finish_reason: null }]);
      if (tool_calls) delta.tool_calls = tool_calls.map((call, toolIndex) => ({ ...call, index: toolIndex }));
      if (Object.keys(delta).length) chunk([{ index, delta, finish_reason: null, logprobs: choice.logprobs }]);
      chunk([{ index, delta: {}, finish_reason: choice.finish_reason ?? 'stop' }]);
    }
    if (original.stream_options?.include_usage && reply.usage) chunk([], reply.usage);
    res.end('data: [DONE]\n\n');
    return;
  }

  if (protocol === 'messages') {
    const { content, usage, stop_reason, stop_sequence, ...meta } = reply;
    event('message_start', { message: { ...meta, content: [], stop_reason: null, stop_sequence: null,
      usage: { ...usage, output_tokens: 0 } } });
    for (const [index, block] of (content ?? []).entries()) {
      const start = (content_block) => event('content_block_start', { index, content_block });
      const delta = (data) => event('content_block_delta', { index, delta: data });
      switch (block.type) {
        case 'text':
          start({ type: 'text', text: '' });
          if (block.text) delta({ type: 'text_delta', text: block.text });
          for (const citation of block.citations ?? []) delta({ type: 'citations_delta', citation });
          break;
        case 'thinking':
          start({ type: 'thinking', thinking: '' });
          if (block.thinking) delta({ type: 'thinking_delta', thinking: block.thinking });
          if (block.signature) delta({ type: 'signature_delta', signature: block.signature });
          break;
        case 'tool_use':
        case 'server_tool_use':
          start({ ...block, input: {} });
          delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) });
          break;
        default:
          start(block);
      }
      event('content_block_stop', { index });
    }
    event('message_delta', { delta: { stop_reason, stop_sequence: stop_sequence ?? null }, usage });
    event('message_stop', {});
    res.end();
    return;
  }

  const skeleton = { ...reply, status: 'in_progress', output: [], usage: null };
  event('response.created', { response: skeleton });
  event('response.in_progress', { response: skeleton });
  for (const [output_index, item] of (reply.output ?? []).entries()) {
    const position = { output_index, item_id: item.id };
    if (item.type === 'message') {
      event('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', content: [] } });
      for (const [content_index, part] of (item.content ?? []).entries()) {
        const location = { ...position, content_index };
        if (part.type === 'output_text') {
          event('response.content_part.added', { ...location, part: { ...part, text: '', annotations: [] } });
          if (part.text) event('response.output_text.delta', { ...location, delta: part.text, logprobs: [] });
          for (const [annotation_index, annotation] of (part.annotations ?? []).entries()) {
            event('response.output_text.annotation.added', { ...location, annotation_index, annotation });
          }
          event('response.output_text.done', { ...location, text: part.text, logprobs: [] });
        } else if (part.type === 'refusal') {
          event('response.content_part.added', { ...location, part: { ...part, refusal: '' } });
          event('response.refusal.delta', { ...location, delta: part.refusal });
          event('response.refusal.done', { ...location, refusal: part.refusal });
        } else {
          event('response.content_part.added', { ...location, part });
        }
        event('response.content_part.done', { ...location, part });
      }
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const standard = item.type === 'function_call';
      const field = standard ? 'arguments' : 'input';
      const prefix = standard ? 'response.function_call_arguments' : 'response.custom_tool_call_input';
      event('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', [field]: '' } });
      if (item[field]) event(`${prefix}.delta`, { ...position, delta: item[field] });
      event(`${prefix}.done`, { ...position, [field]: item[field] ?? '' });
    } else if (item.type === 'web_search_call') {
      event('response.output_item.added', { output_index, item: { ...item, status: 'in_progress' } });
      event('response.web_search_call.in_progress', position);
      event('response.web_search_call.searching', position);
      if (item.status === 'completed') event('response.web_search_call.completed', position);
    } else {
      event('response.output_item.added', { output_index, item });
    }
    event('response.output_item.done', { output_index, item });
  }
  const state = ['incomplete', 'failed', 'cancelled'].includes(reply.status) ? reply.status : 'completed';
  event(`response.${state}`, { response: reply });
  res.end();
}
