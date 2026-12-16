import { averageLinkClusters, centerVectors } from '../signals/cluster.ts';
import { centroid, dot, unit } from '../signals/vectors.ts';

export interface Click {
  id: string; title: string; direction: 'more'|'less'; vec: number[]; createdAt: string;
  origin: string; private: boolean;
}
export interface ClickCluster { direction: 'more'|'less'; clicks: Click[]; centroid: number[]; central: Click }
/** Stable input ordering, separate directions and dimensions, centred over the entire click set. */
export function clusterClicks(clicks: Click[], threshold=0.35): ClickCluster[] {
  const out: ClickCluster[]=[];
  const valid=clicks.filter(c=>unit(c.vec));
  for(const dim of [...new Set(valid.map(c=>c.vec.length))].sort((a,b)=>a-b)) {
    const all=valid.filter(c=>c.vec.length===dim).sort((a,b)=>a.id<b.id?-1:1);
    const raw=all.map(c=>unit(c.vec)!);
    // Identical clicks have no shared drift to subtract: preserve their exact agreement.
    const space=raw.every(v=>v.every((n,j)=>n===raw[0]![j]))?raw:centerVectors(raw);
    for(const direction of ['more','less'] as const) {
      const indexes=all.flatMap((c,i)=>c.direction===direction?[i]:[]);
      for(const group of averageLinkClusters(indexes.map(i=>space[i]!),threshold)) {
        const members=group.map(i=>all[indexes[i]!]!);const center=centroid(members.map(c=>unit(c.vec)!))!;
        const central=[...members].sort((a,b)=>dot(unit(b.vec)!,center)-dot(unit(a.vec)!,center)||(a.id<b.id?-1:1))[0]!;
        out.push({direction,clicks:members,centroid:center,central});
      }
    }
  }
  return out.sort((a,b)=>b.clicks.length-a.clicks.length||(a.central.id<b.central.id?-1:1));
}
/** Recent support counts most; direction stays a sign outside this bounded magnitude. */
export function supportWeight(clicks: Pick<Click,'createdAt'>[], now=new Date()): number {
  const support=clicks.reduce((sum,c)=>sum+Math.pow(0.5,Math.max(0,now.getTime()-Date.parse(c.createdAt))/86400000/90),0);
  return Math.round(Math.min(5,Math.max(0.1,1+Math.log2(1+support)/2))*10)/10;
}
export function grounded(vec: number[], own: ClickCluster, clusters: ClickCluster[], floor: number): boolean {
  const v=unit(vec);if(!v||v.length!==own.centroid.length)return false;
  const similarity=dot(v,own.centroid);
  return similarity>=floor && clusters.every(c=>c===own||c.centroid.length!==v.length||similarity>dot(v,c.centroid));
}
