import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blueskyPost } from '../src/social/bluesky.ts';
import { bskyEntry, DID } from './social-fixtures.ts';

// Invented posts only. The record carries a strong ref to the quoted post; its text and link card exist
// only in the hydrated view (app.bsky.embed.record#view / recordWithMedia#view).
const QUOTED = `at://did:plc:quotedfixture/app.bsky.feed.post/q1`;
const quotedAuthor = {did:'did:plc:quotedfixture',handle:'quoted.example.test'};
function viewRecord(extra: Record<string,unknown> = {}) {
  return {$type:'app.bsky.embed.record#viewRecord',uri:QUOTED,cid:'invented-q1',author:quotedAuthor,
    value:{text:'An invented quoted post about a solar sail launch',
      facets:[{features:[{$type:'app.bsky.richtext.facet#link',uri:'https://facet.example.test/a'}]}]},
    embeds:[{$type:'app.bsky.embed.external#view',external:{uri:'https://news.example.test/sail?utm_source=x',title:'Invented',description:''}}],
    ...extra};
}
function quoting(view: unknown, recordEmbed: unknown = {$type:'app.bsky.embed.record',record:{uri:QUOTED,cid:'invented-q1'}}) {
  const entry = bskyEntry(7);
  const record = {...entry.post.record,facets:[],embed:recordEmbed};
  delete (record as {reply?:unknown}).reply;
  return {...entry,post:{...entry.post,record,embed:view}} as unknown as Parameters<typeof blueskyPost>[0];
}

test('a quote post keeps the quoted text and links from the view', () => {
  const post = blueskyPost(quoting({$type:'app.bsky.embed.record#view',record:viewRecord()}),0)!;
  assert.equal(post.data.quote?.uri,QUOTED);
  assert.equal(post.data.quote?.text,'An invented quoted post about a solar sail launch');
  assert.deepEqual(post.data.quote?.links,['https://facet.example.test/a','https://news.example.test/sail?utm_source=x']);
  assert.deepEqual(post.data.links,[],'the quoted links are not the post\'s own links');
});

test('recordWithMedia: the quoted view sits one level down', () => {
  const recordEmbed = {$type:'app.bsky.embed.recordWithMedia',record:{record:{uri:QUOTED,cid:'invented-q1'}},
    media:{$type:'app.bsky.embed.images',images:[{alt:'invented'}]}};
  const view = {$type:'app.bsky.embed.recordWithMedia#view',record:{record:viewRecord()},media:{images:[{alt:'invented'}]}};
  const post = blueskyPost(quoting(view,recordEmbed),0)!;
  assert.equal(post.data.quote?.text?.startsWith('An invented quoted post'),true);
  assert.equal(post.data.quote?.links?.length,2);
});

test('a hidden, labelled, mismatched or missing quoted view adds nothing', () => {
  const cases = [
    viewRecord({labels:[{val:'porn'}]}),
    viewRecord({author:{...quotedAuthor,viewer:{blocking:'at://x'}}}),
    viewRecord({uri:`at://${DID}/app.bsky.feed.post/other`}),
    {$type:'app.bsky.embed.record#viewNotFound',uri:QUOTED},
  ];
  for (const record of cases) {
    const post = blueskyPost(quoting({$type:'app.bsky.embed.record#view',record}),0)!;
    assert.equal(post.data.quote?.uri,QUOTED);
    assert.equal(post.data.quote?.text,undefined);
    assert.equal(post.data.quote?.links,undefined);
  }
});
