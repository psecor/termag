import React from 'react';
import type { VercelModelDetails, VercelModelPerformance } from '../services/api';
import { modelTokenCount } from './modelSearch';

const CAPABILITIES: Record<string, string> = {
  reasoning: 'Reasoning',
  'tool-use': 'Tool calling',
  vision: 'Vision',
  'file-input': 'File input',
  'structured-output': 'Structured output',
  'open-weights': 'Open weights',
};

const USD = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4,
});

export function VercelModelRow({ id, label, context, details, performance, running }: {
  id: string; label: string; context?: number; details?: VercelModelDetails; performance?: VercelModelPerformance; running?: boolean;
}) {
  const reason = details?.unavailableReason;
  const pricing = details?.pricing;
  const capabilities = Object.entries(CAPABILITIES).filter(([tag]) => details?.tags?.includes(tag));
  return (
    <span className="vercel-model-row">
      <span className="vercel-model-summary">
        <span className="vercel-model-heading">
          <span className="vercel-model-name" title={label}>{label}</span>
          <span className="vercel-model-id" title={id}>{id}</span>
          {running && <span className="vercel-model-running">Running now</span>}
        </span>
        {details?.description && <span className="vercel-model-description" title={details.description}>{details.description}</span>}
        {(reason || capabilities.length > 0 || details?.providerDependent) && (
          <span className="vercel-model-tags" title={capabilities.map(([, name]) => name).join(', ') || undefined}>
            {reason ? <span className="vercel-model-unavailable">
              {reason === 'no-zdr' ? 'No zero data retention route' : 'No prompt-training protection'}
            </span> : details?.providerDependent && <span className="vercel-model-route">Privacy varies by provider</span>}
            {capabilities.map(([tag, name]) => <span className="vercel-model-tag" key={tag}>{name}</span>)}
          </span>
        )}
      </span>
      {(context || details?.maxOutput || pricing || performance) && (
        <span className="vercel-model-metrics">
          {(context || details?.maxOutput) && <span className="vercel-model-limits">
            {context && <span><strong>{modelTokenCount(context)}</strong> context</span>}
            {details?.maxOutput && <span><strong>{modelTokenCount(details.maxOutput)}</strong> max output</span>}
          </span>}
          {pricing && <span className="vercel-model-pricing"
            title={pricing.varies ? 'Base USD per 1M tokens. Rates can vary by provider or context.' : 'USD per 1M tokens'}>
            {pricing.input != null && <span><strong>{USD.format(pricing.input)}</strong> input</span>}
            {pricing.output != null && <span><strong>{USD.format(pricing.output)}</strong> output</span>}
            <span>/ 1M</span>
          </span>}
          {performance && <span className="vercel-model-performance" title="Best provider medians over the past hour">
            {performance.tokensPerSecond != null && <span><strong>{Math.round(performance.tokensPerSecond)}</strong> tok/s</span>}
            {performance.firstTokenMs != null && <span><strong>{Math.round(performance.firstTokenMs)}</strong> ms first token</span>}
          </span>}
        </span>
      )}
    </span>
  );
}
