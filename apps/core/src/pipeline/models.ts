import { endpointSet, type EnrichConfig, type LlmFeatureConfig } from '../enrich/config.ts';
async function answers(config: LlmFeatureConfig): Promise<boolean> {
  if (!endpointSet(config)) return false;
  try {
    const response=await fetch(`${config.baseUrl}/models`,{signal:AbortSignal.timeout(2000),redirect:'error',
      headers:config.apiKey?{Authorization:`Bearer ${config.apiKey}`}:{}});
    await response.body?.cancel();
    return response.ok;
  } catch {return false;}
}
export async function checkModels(config: EnrichConfig) {
  const [llm,embedding]=await Promise.all([answers(config.articleSummary),answers(config.embedding)]);
  return {llm,embedding};
}
/** Today's model check, cached for a minute per set of endpoints (the settings may change in between). */
export function modelHealth(config: () => Promise<EnrichConfig>) {
  let cached: Promise<Awaited<ReturnType<typeof checkModels>>> | undefined;
  let expires=0;let key='';
  return async () => {
    const current=await config();
    const currentKey=JSON.stringify([current.articleSummary,current.embedding]);
    if (!cached || Date.now()>expires || currentKey!==key) { expires=Date.now()+60_000;key=currentKey;cached=checkModels(current); }
    return cached;
  };
}
