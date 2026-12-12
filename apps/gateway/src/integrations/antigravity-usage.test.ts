import assert from 'node:assert/strict';
import test from 'node:test';
import { projectTrajectoryUsage, projectQuotaGroups, projectLegacyModelQuotas } from './antigravity-usage.js';

test('canonical generator totals exclude duplicate retries, step copies and thinking subtotals', () => {
 const usage={inputTokens:'100',outputTokens:'20',thinkingOutputTokens:'12',cacheReadTokens:'80',cacheWriteTokens:'5',responseHeader:{secret:'hidden'}};
 const result=projectTrajectoryUsage({numTotalGeneratorMetadata:2,trajectory:{steps:[{metadata:{modelUsage:usage}}],generatorMetadata:[
  {stepIndices:[2],chatModel:{usage,retryInfos:[{usage}],chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:180,maxContextTokens:1000}}}},
  {stepIndices:[7],chatModel:{usage:{inputTokens:'30',outputTokens:'4'},chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:90,maxContextTokens:1000}}}},
 ]}});
 assert.deepEqual(result.usage,{calls:2,inputTokens:130,outputTokens:24,cacheReadTokens:80,cacheWriteTokens:5});
 assert.deepEqual(result.context,{used:90,limit:1000,step:8});assert.equal(result.complete,true);
 assert(!JSON.stringify(result).includes('hidden'));
});
test('missing records remain unknown, partial histories are labeled, valid zero is retained',()=>{
 assert.equal(projectTrajectoryUsage({}).usage,null);assert.equal(projectTrajectoryUsage({}).context,null);
 const result=projectTrajectoryUsage({numTotalGeneratorMetadata:3,trajectory:{generatorMetadata:[{chatModel:{usage:{inputTokens:'0',outputTokens:'0'}}}]}});
 assert.equal(result.complete,false);assert.equal(result.usage?.calls,1);assert.equal(result.usage?.inputTokens,0);
});
test('native summary preserves separate five-hour and weekly windows, including zero and unknown',()=>{
 const values=projectQuotaGroups({response:{groups:[{displayName:'Gemini Models',private:'hidden',buckets:[
  {bucketId:'weekly',window:'weekly',remainingFraction:0.37,resetTime:'2026-11-22T07:21:28Z'},
  {bucketId:'five',window:'5h',remainingFraction:0,resetTime:'2026-11-17T01:00:00Z'},
  {bucketId:'unknown',window:'daily',remainingFraction:1.5,resetTime:'bad'},
 ]}]}});
 assert.deepEqual(values[0]?.buckets.map((v:any)=>[v.window,v.remainingFraction]),[['5h',0],['weekly',0.37],['daily',null]]);
 assert.notEqual(values[0]?.buckets[0].resetAt,values[0]?.buckets[1].resetAt);
 assert.equal(values[0]?.buckets[2].resetAt,null);assert(!JSON.stringify(values).includes('hidden'));
 assert.deepEqual(projectQuotaGroups({clientModelConfigs:[{quotaInfo:{remainingFraction:1}}]}),[]);
 assert.deepEqual(projectQuotaGroups({}),[]);
});

test('legacy clients retain real per-model quota data independently of new shared quota windows',()=>{
 const legacy=projectLegacyModelQuotas({clientModelConfigs:[{modelId:'gemini-x',label:'Gemini',quotaInfo:{remainingFraction:0,resetTime:'2026-11-17T03:00:00Z'}}]});
 assert.equal(legacy[0]?.remainingFraction,0);assert.equal(legacy[0]?.id,'gemini-x');assert.deepEqual(projectLegacyModelQuotas({response:{groups:[]}}),[]);
});

test('epoch-zero reset times (1970-01-01T00:00:00Z) are normalized to null', () => {
 const groups = projectQuotaGroups({
  response: {
   groups: [{
    displayName: 'Claude and GPT models',
    buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' }],
   }],
  },
 });
 assert.equal(groups[0]?.buckets[0]?.resetAt, null);
 const legacy = projectLegacyModelQuotas({
  clientModelConfigs: [{ modelId: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', quotaInfo: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' } }],
 });
 assert.equal(legacy[0]?.resetAt, null);
});
