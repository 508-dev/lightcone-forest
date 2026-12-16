import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateSections, scoreSections, type SectionCandidate } from '../src/edition/sections.ts';
import { DEFAULT_WEIGHTS, EMPTY_PREFERENCES } from '../src/edition/score.ts';
const opts={weights:DEFAULT_WEIGHTS,sectionWeights:{},coverageWeight:0.15,minSimilarity:0.45};
const candidate=(id:string,section:string,engagement:number,published=0):SectionCandidate=>({id,section,engagement,published,
  isHn:section==='Hacker News',coverage:1,canonicalKey:id,vectors:{storyVec:null,themes:[]}});

test('section percentile ranks HN by engagement and feeds by coverage then time; weights compare sections',()=>{
  const items=[candidate('h1','Hacker News',0.9),candidate('h2','Hacker News',0.3),candidate('f1','Science',0,10),candidate('f2','Science',0,20)];
  const scored=scoreSections(items,EMPTY_PREFERENCES,opts);
  assert.equal(scored[0]!.score,1);assert.equal(scored[1]!.score,0.5);
  assert.equal(scored[2]!.score,0.5);assert.equal(scored[3]!.score,1);
  const boosted=scoreSections(items,EMPTY_PREFERENCES,{...opts,sectionWeights:{Science:2}});
  assert.equal(boosted[3]!.score,2);
  items[2]!.coverage=2;
  assert.ok(scoreSections(items,EMPTY_PREFERENCES,opts)[2]!.score>1);
});

test('front page spans sections, reserves one brief each, and fills round-robin without exceeding budget',()=>{
  const items=Array.from({length:9},(_,i)=>({id:String(i),section:['Hacker News','Science','Newsletters'][i%3]!,leadWords:100,briefWords:20,leadEligible:true}));
  const result=allocateSections(items,{wordBudget:300,maxLeads:3,sectionOrder:['Hacker News','Science','Newsletters']});
  assert.deepEqual(result.leads.map(i=>i.section),['Hacker News','Science']);
  assert.ok(['Hacker News','Science','Newsletters'].every(s=>result.briefs.some(i=>i.section===s)));
  assert.ok(result.words<=300);
  assert.equal(result.leads.length+result.briefs.length+result.omitted.length,9);
  const tiny=allocateSections(items,{wordBudget:60,maxLeads:6,sectionOrder:['Hacker News','Science','Newsletters']});
  assert.equal(tiny.leads.length,0);assert.equal(new Set(tiny.briefs.map(i=>i.section)).size,3);
});

test('ties are broken by canonical URL, then title, then id: never by input order, so leads are stable across builds',async()=>{
  const {rankStories,stableOrder}=await import('../src/edition/score.ts');
  const {representativeOrder}=await import('../src/edition/build.ts');
  // Same section, same coverage and publish time; ids deliberately in the opposite order to the URLs.
  const tied=(id:string,key:string,title='Same title'):SectionCandidate=>({...candidate(id,'Science',0,5),canonicalKey:key,title});
  const items=[tied('c','https://a.example.test/1'),tied('b','https://b.example.test/2'),tied('a','https://c.example.test/3'),
    tied('z','https://a.example.test/0','B title'),tied('y','https://a.example.test/0','A title')];
  const order=(list:SectionCandidate[])=>{
    const scored=scoreSections(list,EMPTY_PREFERENCES,opts);const byId=new Map(list.map(c=>[c.id,c]));
    return rankStories(scored,s=>({canonicalKey:byId.get(s.id)!.canonicalKey,title:byId.get(s.id)!.title,id:s.id})).map(s=>s.id);
  };
  const expected=['y','z','c','b','a'];
  assert.deepEqual(order(items),expected);
  for(let i=0;i<20;i++){const shuffled=[...items];for(let j=shuffled.length-1;j>0;j--){const k=(i*7+j*13)%(j+1);[shuffled[j],shuffled[k]]=[shuffled[k]!,shuffled[j]!];}
    assert.deepEqual(order(shuffled),expected);}
  assert.ok(stableOrder({id:'b',canonicalKey:'x',title:'Ä'},{id:'a',canonicalKey:'x',title:'Z'})>0,'codepoint order, not locale order');
  // The representative of duplicate coverage doesn't depend on input order either.
  const dup=(id:string,sourceTitle:string)=>({id,sourceTitle});
  for(const list of [[dup('2','Beta'),dup('1','Alpha')],[dup('1','Alpha'),dup('2','Beta')]])
    assert.equal([...list].sort(representativeOrder(()=>1))[0]!.sourceTitle,'Alpha');
});
