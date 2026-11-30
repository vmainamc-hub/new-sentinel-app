/**
 * Split Martingale for the Oracle.
 * A split martingale works toward recovering one slice of the accumulated loss at a time.
 */
export interface SplitMartingaleConfig { baseStake:number; slices:number; maxStakeMultiple:number; maxRecoveryLosses:number; maxDeficit:number; minStake:number; }
export interface SplitMartingaleState { deficit:number; slicesLeft:number; recoveryLosses:number; writtenOff:number; }
export const SPLIT_DEFAULTS = { slices:4, maxStakeMultiple:5, maxRecoveryLosses:6 } as const;
const MIN_STAKE=0.35;
const cents=(n:number):number=>Math.round(n*100)/100;
const positive=(n:number,fallback:number):number=>(Number.isFinite(n)&&n>0?n:fallback);
export const normalizeSplit=(raw:{baseStake?:unknown;slices?:unknown;maxStakeMultiple?:unknown;maxRecoveryLosses?:unknown;maxDeficit?:unknown}):SplitMartingaleConfig=>({
 baseStake:positive(Number(raw.baseStake),1),
 slices:Math.min(10,Math.max(1,Math.round(positive(Number(raw.slices),SPLIT_DEFAULTS.slices)))),
 maxStakeMultiple:Math.max(1,positive(Number(raw.maxStakeMultiple),SPLIT_DEFAULTS.maxStakeMultiple)),
 maxRecoveryLosses:Math.max(1,Math.round(positive(Number(raw.maxRecoveryLosses),SPLIT_DEFAULTS.maxRecoveryLosses))),
 maxDeficit:Number(raw.maxDeficit)>0?Number(raw.maxDeficit):0,
 minStake:MIN_STAKE,
});
export const freshSplit=(cfg:SplitMartingaleConfig):SplitMartingaleState=>({deficit:0,slicesLeft:cfg.slices,recoveryLosses:0,writtenOff:0});
export const splitStake=(s:SplitMartingaleState,cfg:SplitMartingaleConfig,payoutRatio:number):number=>{
 const base=cents(cfg.baseStake);
 if(s.deficit<=0.004||!(payoutRatio>0))return base;
 const slice=s.deficit/Math.max(1,s.slicesLeft);
 const wanted=slice/payoutRatio;
 const capped=Math.min(Math.max(wanted,cfg.baseStake),cfg.baseStake*cfg.maxStakeMultiple);
 return cents(Math.max(capped,cfg.minStake));
};
export type SplitEvent='none'|'recovering'|'recovered'|'gave-up';
export const splitAfterTrade=(s:SplitMartingaleState,cfg:SplitMartingaleConfig,stake:number,profit:number):{state:SplitMartingaleState;event:SplitEvent}=>{
 if(profit>0){
  if(s.deficit<=0.004)return {state:{...s,deficit:0,slicesLeft:cfg.slices,recoveryLosses:0},event:'none'};
  const deficit=Math.max(0,s.deficit-profit);
  if(deficit<=0.004)return {state:{...s,deficit:0,slicesLeft:cfg.slices,recoveryLosses:0},event:'recovered'};
  return {state:{...s,deficit,slicesLeft:Math.max(1,s.slicesLeft-1),recoveryLosses:0},event:'recovering'};
 }
 const lost=Math.abs(Number.isFinite(profit)&&profit<0?profit:stake);
 const deficit=s.deficit+lost;
 const recoveryLosses=s.recoveryLosses+1;
 if(recoveryLosses>=cfg.maxRecoveryLosses||(cfg.maxDeficit>0&&deficit>cfg.maxDeficit)){
  return {state:{deficit:0,slicesLeft:cfg.slices,recoveryLosses:0,writtenOff:s.writtenOff+deficit},event:'gave-up'};
 }
 return {state:{...s,deficit,recoveryLosses},event:'recovering'};
};
