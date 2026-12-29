# Models

Lightcone Forest uses two OpenAI-compatible endpoints:

- a **language model** (chat completions) for summaries, story pairing, social judging, and
  interest proposals;
- an **embedding model** for story grouping, meaning signals, social topics, mutes, and interests.

The instance admin sets both under **Settings → Models**. Environment variables (`LF_LLM_*`,
`LF_EMBEDDING_*`) are the defaults; values saved on the page override them, and the page shows
where each value comes from. Nothing is assumed: with neither set, the endpoint is "not set" and
the steps that need it say so.

Model requests time out after 180 seconds. Pipeline chat and embedding calls retry a network error,
408, 429, or 5xx up to three times with short waits; the Settings → Models Test button makes one
short request with a 20-second timeout and uses a reserved slot beside the pipeline calls.

On the page, each endpoint has a base URL, a model name, and an optional API key.

- **Presets** fill in the base URL only.
- **Test** makes one small request and says in plain words whether it works, can't connect, is
  unauthorized, or doesn't know the model. For the embedding model, it also gives the size of the
  vectors it returns.
- **Any host:** the Test button and every model call go to whatever base URL the admin enters,
  including local and private addresses, because local model servers live there. Only the
  instance admin can set it. Model endpoints are not behind the guard that keeps feed and article
  fetches to public addresses.
- **API keys** are stored encrypted with `LF_SECRETS_KEY`. Without that key, a key can't be saved
  here, though one set in the environment still works. A saved key is never shown again: the page
  says "set" or "not set" and offers to replace it.
- **Prices** are optional USD per million tokens: input and output for chat, input for embeddings.
  Leave an unknown price blank; zero means free. Changes are kept in the price history. Prices apply
  to the named model when each usage row is written, and changing them never changes older rows.
  When changing the model, unchanged prices are cleared unless you confirm that they apply to the
  new model. Prices for a different model are not shown as current.
- **Model usage** shows calls, tokens, and cost by workspace, feature, and model for the last 7 and
  30 days. Shared work has its own line. If any call in a line has no known price, its cost says
  "no price set". Usage recorded before prices were introduced is unpriced.

## Set-ups

Any server that speaks the OpenAI API (`/v1/chat/completions` and `/v1/embeddings`) works. The
language model must follow instructions to answer in JSON; it never needs tools or images.

### Hosted

| Service | Base URL | Language model | Embedding model |
|---|---|---|---|
| OpenAI | `https://api.openai.com/v1` | a small, inexpensive chat model | `text-embedding-3-small` |
| OpenRouter | `https://openrouter.ai/api/v1` | any chat model it lists | any embedding model it lists, or use OpenAI's directly |

Set the API key on each endpoint. With a hosted service, the text of the stories you read (titles,
article text, discussions, posts from people you follow) is sent to that service.

### Local

| Server | Base URL (default port) | Notes |
|---|---|---|
| Ollama | `http://127.0.0.1:11434/v1` | `ollama pull` a chat model and an embedding model (for example `qwen3-embedding`). |
| llama.cpp server | `http://127.0.0.1:8080/v1` | One model per server: run two servers, one with `--embedding`, on two ports. |
| vLLM | `http://127.0.0.1:8000/v1` | As with llama.cpp, one model per server. |
| LM Studio | `http://127.0.0.1:1234/v1` | Load a chat model and an embedding model and start the server. |

From the compose stack, `127.0.0.1` is the core's own container. To reach a model server running
on the host, use `http://host.docker.internal:<port>/v1` and add
`extra_hosts: ["host.docker.internal:host-gateway"]` to the core service, or run the model server
as another service in the same compose project and use its service name. Local models are slow on
a busy day: enriching can take up to an hour on a small machine, and Today shows the progress.

## Choosing a chat model

Reasoning models think before they answer. They summarise more faithfully in our tests: fewer
summaries state claims as fact, merge separate events, or add details the article doesn't contain.

They also use more output tokens: about four times as many as a non-reasoning model for a summary.
The app's output ceilings allow for them. A reply that reaches its output ceiling with no answer
is retried once with double the ceiling, up to 16,384 tokens, and then reported as its own error.
Non-reasoning models still stop as soon as their answer is complete, so the higher ceilings cost
nothing for them.

## The embedding query prefix

Some embedding models are trained to embed a *query* with an instruction in front of it, and a
*document* without one. Lightcone Forest embeds stories as documents and the texts you react to
(liked themes, interests, mutes) as queries.

- The default is **no prefix**: queries and documents are embedded the same way.
- You can set an instruction template instead. It must contain `{text}`.
- When the model name looks like Qwen3-Embedding, the page suggests the Qwen3 template. It is never
  applied silently: choose "Use the suggested template" to save it.
- Query vectors are cached by model and template, so changing the prefix makes the old cache
  unused; the next run embeds the queries again.

## Changing the embedding model

Vectors from different models can't be compared. Every vector cache — stories and posts, themes,
interests, mutes, and social topics — is keyed by the model that made it, so after a change:

- stories without a vector from the current model simply lack the meaning signals (grouping by
  meaning, similarity to what you liked, social matching) until they are embedded again; nothing
  mixes vectors of two models;
- **Re-embed recent items** under Settings → Models embeds the stories and posts of the last 7 days
  again, with the reader-side texts (liked and less-liked stories and themes, accepted interests,
  text mutes, and imported topic mutes). It runs on demand, one job at a time, and shows its
  progress;
- topic mutes made under the old model keep working by their title until they are re-embedded;
- the absolute thresholds below reset to their defaults, with a notice on Today and an entry in
  each workspace's settings history.

## Similarity thresholds

Each threshold compares cosine similarities. How it reacts to a new model depends on its kind:

- **Absolute**: compares a raw cosine to a fixed number. Different models spread cosines
  differently, so these are settings, and they reset to their defaults when the embedding model
  changes.
- **Day-centred**: compares cosines after subtracting the day's mean vector, or measures a margin
  against the day's own spread. Mostly model-independent.
- **Rank-based**: uses nearest neighbours or orderings, not values. Model-independent.

| Setting | Default | Kind | Used for |
| --- | --- | --- | --- |
| `scoring.min_similarity` | 0.45 | Absolute (also gated by a one-sigma margin within the day) | A story's similarity to what you liked |
| `social.match_threshold` | 0.60 | Absolute | Matching a social topic to a story |
| `social.match_band` | 0.10 | Absolute (a band below the match threshold) | Near matches, and joining topics to stories |
| `social.mute_threshold` | 0.75 | Absolute | Topic mutes |
| `social.text_mute_threshold` | 0.62 | Absolute | Text mutes |
| `interests.grounding_floor` | 0.6 | Absolute (plus a rank check: the nearest cluster must be your own) | Grounding a proposed interest in your clicks |
| `interests.match_threshold` | 0.75 | Absolute | Matching stories to accepted interests |
| `social.cluster_threshold` | 0.35 | Day-centred | Clustering a day's posts into topics |
| `TOPIC_MERGE` (code) | 0.4 | Day-centred | Merging near-duplicate topics |
| `grouping.meaning_threshold` | 0.75 | Day-centred, with mutual nearest neighbours (rank-based) | Grouping stories by meaning |
| `grouping.meaning_band` | 0.2 | Day-centred | The margin a meaning group needs over the next candidate |
| `interests.cluster_threshold` | 0.35 | Centred over your click set | Clustering clicks into proposed interests |
| `grouping.title_overlap` | 0.8 | Not embedding-based (word overlap) | Grouping stories by title |

## Provider quirks

Different servers accept slightly different requests. Lightcone Forest handles these, retrying
once and remembering the answer per endpoint and model until the core restarts:

- a model that rejects `temperature` is asked again without it;
- a model that wants `max_completion_tokens` instead of `max_tokens` gets it;
- JSON wrapped in code fences or surrounded by prose is still read;
- `reasoning_content` and `<think>` blocks are never taken as the answer;
- a reply cut off at the output ceiling with no answer is retried once with double the ceiling, up
  to 16,384 tokens, then reported as `model-truncated`;
- embeddings that come back out of order are put back in input order;
- an endpoint that rejects batches, or returns fewer vectors than inputs, is sent one input at a
  time.

## What each feature costs in calls

Model usage is recorded in `llm_usage`. Embedding calls use the endpoint's reported input token
count, or zero when it reports none.
Enrichment is cached: a story is summarized and embedded once, whichever editions it appears in.
Enrichment writes summaries first, then embeds eligible stories and social posts in batches. The
re-embed job uses batches too. Batches do not mix workspaces; Stop is checked between batches.

| Feature | Language model | Embedding model |
|---|---|---|
| Article summary | 1 call per story with article text (once) | — |
| Discussion summary (Hacker News, Reddit) | 1 call per discussed story, 2 if the first answer is empty | — |
| Story vector | — | 1 input per story (batched, 32 per request by default) |
| Grouping stories | Up to `grouping.model_checks` (20) yes/no questions per edition for uncertain pairs, cached per workspace | — |
| Social signals | 1 short yes/no per uncertain post-to-story match, 1 per uncertain topic-to-story match, 1 per topic summary, 1 per story with reactions, 1 for the day's summary | 1 input per post |
| Likes, mutes, interests | — | 1 input per new text (cached by model and template) |
| Interest proposals | 1 call per proposed interest | — |
| Re-embed recent items | — | 1 input per story and post of the last 7 days, plus your texts |
| Test buttons | 1 small request (up to 512 output tokens) | 1 input |

A day with 150 stories, 40 of them with discussions, and no social accounts is about 200
language-model calls and 150 embedding inputs the first time it is built. A rebuild of the same
day costs almost nothing.
