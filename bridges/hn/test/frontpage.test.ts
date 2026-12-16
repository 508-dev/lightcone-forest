import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontPage } from '../src/frontpage.ts';

const FRONT_PAGE = `<!DOCTYPE html><html><head><title>Hacker News</title></head><body><center>
<table border="0" cellpadding="0" cellspacing="0" class="itemlist">
  <tr class='athing submission' id='40000001'>
    <td align="right" valign="top" class="title"><span class="rank">1.</span></td>
    <td valign="top" class="votelinks"><center><a id="up_40000001" href="vote?id=40000001"><div class="votearrow"></div></a></center></td>
    <td class="title"><span class="titleline"><a href="https://example.com/first">Synthetic first story</a><span class="sitebit comhead"> (<a href="from?site=example.com"><span class="sitestr">example.com</span></a>)</span></span></td>
  </tr>
  <tr><td colspan="2"></td><td class="subtext"><span class="subline"><span class="score">42 points</span> by <a href="user?id=alice">alice</a> <a href="item?id=40000001">10 comments</a></span></td></tr>
  <tr class="spacer" style="height:5px"></tr>
  <tr class="athing submission" id="40000002">
    <td align="right" valign="top" class="title"><span class="rank">2.</span></td>
    <td valign="top" class="votelinks"><center><a id="up_40000002" href="vote?id=40000002"><div class="votearrow"></div></a></center></td>
    <td class="title"><span class="titleline"><a href="https://example.com/second">Synthetic second story</a></span></td>
  </tr>
  <tr><td colspan="2"></td><td class="subtext"><span class="subline"><span class="score">7 points</span> by <a href="user?id=bob">bob</a> <a href="item?id=40000002">2 comments</a></span></td></tr>
  <tr class="spacer" style="height:5px"></tr>
  <tr class='athing' id='40000003'>
    <td align="right" valign="top" class="title"><span class="rank">3.</span></td>
    <td valign="top" class="votelinks"><center><a id="up_40000003" href="vote?id=40000003"><div class="votearrow"></div></a></center></td>
    <td class="title"><span class="titleline"><a href="item?id=40000003">Synthetic Ask HN</a></span></td>
  </tr>
</table></center></body></html>`;

test('parseFrontPage extracts story ids and ranks in order', () => {
  assert.deepEqual(parseFrontPage(FRONT_PAGE), [
    { id: '40000001', rank: 1 },
    { id: '40000002', rank: 2 },
    { id: '40000003', rank: 3 },
  ]);
});

test('parseFrontPage falls back to position when the rank span is missing', () => {
  const html =
    '<tr class="athing" id="1"><td></td></tr>' +
    '<tr class="athing" id="2"><td><span class="rank">7.</span></td></tr>';
  assert.deepEqual(parseFrontPage(html), [
    { id: '1', rank: 1 },
    { id: '2', rank: 7 },
  ]);
});

test('parseFrontPage returns [] for empty or storyless html', () => {
  assert.deepEqual(parseFrontPage(''), []);
  assert.deepEqual(parseFrontPage('<html><body>nothing here</body></html>'), []);
});
