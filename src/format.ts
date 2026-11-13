import type { Billing } from './auth.js';
import type { Attempt } from './errors.js';

/** xAI reports cost in ticks of 1e-10 USD. */
const TICKS_PER_USD = 1e10;

function outputBlocks(response: any): any[] {
  return (response?.output ?? [])
    .filter((item: any) => item.type === 'message')
    .flatMap((item: any) => item.content ?? []);
}

export function extractText(response: any): string {
  return outputBlocks(response)
    .filter((block) => block.type === 'output_text')
    .map((block) => block.text)
    .join('\n');
}

/** Sources the model read but did not link in the answer itself. */
export function extractUnlinkedSources(response: any, text: string): string[] {
  const urls = outputBlocks(response)
    .flatMap((block) => block.annotations ?? [])
    .filter((annotation: any) => annotation.type === 'url_citation')
    .map((annotation: any) => annotation.url as string);
  return [...new Set(urls)].filter((url) => !text.includes(url));
}

const plural = (count: number, noun: string, pluralNoun = `${noun}s`) => `${count} ${count === 1 ? noun : pluralNoun}`;

/** Which credential answered, and which ones failed before it. */
export interface Via {
  credential: string;
  billing: Billing;
  skipped?: Attempt[];
}

/** Named only when it is not the plain API key, so the historical line stays as it was. */
function viaPart(via?: Via): string | false {
  if (!via || (via.billing === 'metered' && !via.skipped?.length)) {
    return false;
  }
  const skipped = (via.skipped ?? []).map((attempt) => `${attempt.credential} ${attempt.kind}`);
  return `via ${via.credential}` + (skipped.length > 0 ? ` after ${skipped.join(', ')}` : '');
}

const usd = (ticks: number) => `$${(ticks / TICKS_PER_USD).toFixed(4)}`;

/** Metered requests show what they cost; subscription ones show the list price, if any, as not billed. */
function costPart(ticks: number | undefined, billing: Billing): string | false {
  if (billing === 'subscription') {
    return ticks && ticks > 0 ? `${usd(ticks)} at API prices, included in subscription` : 'included in subscription';
  }
  return ticks !== undefined && ticks > 0 && usd(ticks);
}

/** One line with what the request used and what it cost. */
export function formatUsage(response: any, elapsedMs?: number, via?: Via): string {
  const usage = response?.usage ?? {};
  const tools = usage.server_side_tool_usage_details ?? {};
  const parts = [
    response?.model,
    response?.reasoning?.effort && `effort ${response.reasoning.effort}`,
    tools.x_search_calls > 0 && plural(tools.x_search_calls, 'X search', 'X searches'),
    tools.x_posts_fetched > 0 && plural(tools.x_posts_fetched, 'post') + ' fetched',
    tools.x_users_fetched > 0 && plural(tools.x_users_fetched, 'profile') + ' fetched',
    tools.web_search_calls > 0 && plural(tools.web_search_calls, 'web search', 'web searches'),
    usage.total_tokens > 0 && `${usage.total_tokens} tokens`,
    costPart(usage.cost_in_usd_ticks, via?.billing ?? 'metered'),
    elapsedMs !== undefined && `${Math.round(elapsedMs / 1000)} s`,
    viaPart(via),
  ].filter(Boolean);
  return `[${parts.join(' · ')}]`;
}

export function formatResponse(response: any, elapsedMs?: number, via?: Via): string {
  const text = extractText(response);
  const sources = extractUnlinkedSources(response, text);
  return [
    text,
    response?.status === 'incomplete' &&
      `Response truncated (${response.incomplete_details?.reason ?? 'unknown reason'}).`,
    sources.length > 0 && 'Other sources read:\n' + sources.map((url) => `- ${url}`).join('\n'),
    formatUsage(response, elapsedMs, via),
  ]
    .filter(Boolean)
    .join('\n\n');
}
