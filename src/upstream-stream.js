import { responseParts } from './io.js';
import { GatewayError } from './settings.js';

const invalid = () => new GatewayError(502, 'New API 返回的模型流不完整或格式无效');
const slot = (index) => {
  if (!Number.isInteger(index) || index < 0 || index > 65535) throw invalid();
  return index;
};

async function* events(response, limit, signal) {
  let buffer = '';
  let lines = [];
  const emit = () => {
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
    lines = [];
    if (!data) return null;
    if (data === '[DONE]') return { type: '[DONE]' };
    let value;
    try { value = JSON.parse(data); } catch { throw invalid(); }
    if (!value || typeof value !== 'object') throw invalid();
    if (value.type === 'error' || event === 'error' || (value.error && !value.type && !value.choices)) {
      const type = value.error?.type ?? value.code;
      throw new GatewayError(type === 'rate_limit_error' ? 429 : 502, 'New API 在模型流中返回了错误', undefined, 'upstream_stream_error');
    }
    return value.type ? value : { ...value, type: event };
  };
  for await (const part of responseParts(response, limit, signal)) {
    buffer += part;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line) lines.push(line);
      else {
        const event = emit();
        if (event) yield event;
      }
    }
  }
  if (buffer) lines.push(buffer);
  const last = emit();
  if (last) yield last;
}

function append(target, source, field) {
  if (typeof source[field] === 'string') target[field] = (target[field] ?? '') + source[field];
  else if (source[field] === null && !(field in target)) target[field] = null;
}

async function chat(events) {
  const choices = new Map();
  const result = { object: 'chat.completion' };
  for await (const frame of events) {
    if (frame.type === '[DONE]') break;
    for (const name of ['id', 'model', 'created', 'system_fingerprint', 'service_tier', 'usage']) {
      if (frame[name] != null) result[name] = frame[name];
    }
    if (!Array.isArray(frame.choices)) continue;
    for (const chunk of frame.choices) {
      const index = slot(chunk.index ?? 0);
      let choice = choices.get(index);
      if (!choice) {
        choice = { index, message: { role: 'assistant', content: null }, finish_reason: null };
        choices.set(index, choice);
      }
      if (chunk.finish_reason) choice.finish_reason = chunk.finish_reason;
      const { delta = {} } = chunk;
      const { message } = choice;
      if (delta.role) message.role = delta.role;
      for (const field of ['content', 'refusal', 'reasoning', 'reasoning_content']) append(message, delta, field);
      for (const field of ['annotations', 'reasoning_details']) {
        if (Array.isArray(delta[field])) message[field] = [...(message[field] ?? []), ...delta[field]];
      }
      if (delta.audio) {
        message.audio ??= {};
        for (const field of ['id', 'expires_at']) if (delta.audio[field] != null) message.audio[field] = delta.audio[field];
        for (const field of ['data', 'transcript']) append(message.audio, delta.audio, field);
      }
      for (const raw of delta.tool_calls ?? []) {
        message.tool_calls ??= [];
        const tool = message.tool_calls[slot(raw.index ?? 0)] ??= {};
        if (raw.id) tool.id = raw.id;
        if (raw.type) tool.type = raw.type;
        for (const field of ['function', 'custom']) {
          if (!raw[field]) continue;
          tool[field] ??= {};
          append(tool[field], raw[field], 'name');
          append(tool[field], raw[field], field === 'function' ? 'arguments' : 'input');
        }
      }
      if (delta.function_call) {
        message.function_call ??= {};
        append(message.function_call, delta.function_call, 'name');
        append(message.function_call, delta.function_call, 'arguments');
      }
      if (chunk.logprobs) {
        choice.logprobs ??= {};
        for (const field of ['content', 'refusal']) {
          if (Array.isArray(chunk.logprobs[field])) choice.logprobs[field] = [...(choice.logprobs[field] ?? []), ...chunk.logprobs[field]];
        }
      }
    }
  }
  if (!choices.size || [...choices.values()].some((choice) => !choice.finish_reason)) throw invalid();
  result.choices = [...choices.values()].sort((a, b) => a.index - b.index);
  for (const choice of result.choices) {
    if (choice.message.tool_calls) {
      choice.message.tool_calls = choice.message.tool_calls.filter(Boolean).map((tool) => ({ type: 'function', ...tool }));
    }
  }
  return result;
}

async function messages(events) {
  let result;
  const inputs = new Map();
  for await (const frame of events) {
    if (frame.type === 'message_start') result = { ...frame.message, content: [...(frame.message?.content ?? [])] };
    if (!result) continue;
    if (frame.type === 'content_block_start') result.content[slot(frame.index)] = frame.content_block;
    if (frame.type === 'content_block_delta') {
      const block = result.content[slot(frame.index)];
      if (!block || !frame.delta) throw invalid();
      const { delta } = frame;
      for (const field of ['text', 'thinking', 'signature', 'refusal']) append(block, delta, field);
      if (delta.type === 'input_json_delta') inputs.set(frame.index, (inputs.get(frame.index) ?? '') + delta.partial_json);
      if (delta.type === 'citations_delta') (block.citations ??= []).push(delta.citation);
    }
    if (frame.type === 'content_block_stop' && inputs.has(frame.index)) {
      try { result.content[slot(frame.index)].input = JSON.parse(inputs.get(frame.index)); }
      catch { result.content[slot(frame.index)].input = null; }
      inputs.delete(frame.index);
    }
    if (frame.type === 'message_delta') {
      Object.assign(result, frame.delta);
      if (frame.usage) result.usage = { ...result.usage, ...frame.usage };
    }
    if (frame.type === 'message_stop') {
      if (inputs.size || !result.stop_reason) throw invalid();
      return result;
    }
  }
  throw invalid();
}

async function responses(events) {
  const items = [];
  let meta;
  for await (const frame of events) {
    if (['response.created', 'response.in_progress'].includes(frame.type)) meta = { ...meta, ...frame.response };
    if (['response.output_item.added', 'response.output_item.done'].includes(frame.type)) {
      items[slot(frame.output_index ?? items.length)] = frame.item;
    }
    const item = frame.output_index == null ? null : items[slot(frame.output_index)];
    if (frame.type === 'response.function_call_arguments.delta' && item) {
      item.arguments = (item.arguments ?? '') + frame.delta;
    }
    if (frame.type === 'response.function_call_arguments.done' && item) item.arguments = frame.arguments;
    if (frame.type === 'response.custom_tool_call_input.delta' && item) item.input = (item.input ?? '') + frame.delta;
    if (frame.type === 'response.custom_tool_call_input.done' && item) item.input = frame.input;
    if (['response.content_part.added', 'response.content_part.done'].includes(frame.type) && item) {
      (item.content ??= [])[slot(frame.content_index)] = frame.part;
    }
    if (frame.type === 'response.output_text.delta' && item) {
      const text = item.content?.[slot(frame.content_index)];
      if (text) text.text = (text.text ?? '') + frame.delta;
    }
    if (['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'].includes(frame.type)) {
      const stored = frame.response ?? {};
      return { ...meta, ...stored, status: stored.status ?? frame.type.slice(9),
        output: Array.isArray(stored.output) && stored.output.length ? stored.output : items.filter(Boolean) };
    }
  }
  throw invalid();
}

export function upstreamStream(protocol, response, limit, signal) {
  return { chat, messages, responses }[protocol](events(response, limit, signal));
}
