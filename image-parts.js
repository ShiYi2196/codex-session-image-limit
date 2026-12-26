const toolOutputs = new Set(['function_call_output', 'custom_tool_call_output', 'computer_call_output']);

export function* imageFields(body) {
  for (const item of body.input ?? body.messages ?? []) {
    if (!item || typeof item !== 'object') continue;
    let parts;
    if (item.type === 'message' || (!item.type && item.role)) parts = item.content;
    else if (toolOutputs.has(item.type)) parts = item.output;
    else continue;
    for (const part of Array.isArray(parts) ? parts : [parts]) {
      if (!['input_image', 'computer_screenshot', 'image_url'].includes(part?.type)) continue;
      if (typeof part.image_url === 'string') yield [part, 'image_url'];
      else if (typeof part.image_url?.url === 'string') yield [part.image_url, 'url'];
    }
  }
}

export const prepared = '__magpieImageLimitV13';
