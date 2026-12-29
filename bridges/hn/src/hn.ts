import { fetchJson, withRetry } from './fetch.ts';

const FIREBASE_ITEM = 'https://hacker-news.firebaseio.com/v0/item';
const ALGOLIA_ITEM = 'https://hn.algolia.com/api/v1/items';

export interface FirebaseItem {
  id: number;
  type?: string;
  by?: string;
  time?: number;
  text?: string;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  kids?: number[];
  parent?: number;
  deleted?: boolean;
  dead?: boolean;
}

export interface AlgoliaComment {
  id: number;
  created_at?: string;
  created_at_i?: number;
  author?: string | null;
  text?: string | null;
  points?: number | null;
  parent_id?: number | null;
  children?: AlgoliaComment[];
}

export interface AlgoliaItem {
  id: number;
  created_at?: string;
  created_at_i?: number;
  title?: string | null;
  url?: string | null;
  author?: string | null;
  points?: number | null;
  text?: string | null;
  children?: AlgoliaComment[];
}

export async function fetchFirebaseItem(id: number): Promise<FirebaseItem> {
  return withRetry(() => fetchJson<FirebaseItem>(`${FIREBASE_ITEM}/${id}.json`));
}

export async function fetchAlgoliaItem(id: number): Promise<AlgoliaItem> {
  return withRetry(() => fetchJson<AlgoliaItem>(`${ALGOLIA_ITEM}/${id}`));
}
