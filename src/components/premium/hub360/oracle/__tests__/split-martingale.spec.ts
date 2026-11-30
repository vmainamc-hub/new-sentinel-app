import { SPLIT_DEFAULTS, freshSplit, normalizeSplit, splitAfterTrade, splitStake } from '../split-martingale';
const R=0.36;
const cfg=normalizeSplit({baseStake:1});
const lose=(s:ReturnType<typeof freshSplit>,stake:number)=>splitAfterTrade(s,cfg,stake,-stake);
const win=(s:ReturnType<typeof freshSplit>,stake:number)=>splitAfterTrade(s,cfg,stake,stake*R);
describe('split martingale',()=>{
 it('uses safe defaults for bad input',()=>{
  const c=normalizeSplit({baseStake:'x',slices:0,maxStakeMultiple:-3,maxRecoveryLosses:'no'});
  expect(c.baseStake).toBe(1);expect(c.slices).toBe(SPLIT_DEFAULTS.slices);
  expect(c.maxStakeMultiple).toBe(SPLIT_DEFAULTS.maxStakeMultiple);expect(c.maxRecoveryLosses).toBe(SPLIT_DEFAULTS.maxRecoveryLosses);
 });
 it('stays on the base stake with nothing to recover',()=>{expect(splitStake(freshSplit(cfg),cfg,R)).toBe(1);});
 it('grows far slower than a classic martingale and never passes the cap',()=>{
  let s=freshSplit(cfg);const stakes:number[]=[];
  for(let i=0;i<5;i+=1){const st=splitStake(s,cfg,R);stakes.push(st);s=lose(s,st).state;}
  expect(stakes[0]).toBe(1);expect(stakes[1]).toBeLessThan(2);expect(Math.max(...stakes)).toBeLessThanOrEqual(5);
 });
 it('clears the loss with wins and goes back to base',()=>{
  let s=lose(freshSplit(cfg),1).state;let guard=0;
  while(s.deficit>0&&guard<20){const st=splitStake(s,cfg,R);s=win(s,st).state;guard+=1;}
  expect(s.deficit).toBe(0);expect(splitStake(s,cfg,R)).toBe(1);expect(guard).toBeLessThanOrEqual(cfg.slices+2);
 });
 it('gives up after too many losses in a row and writes the loss off',()=>{
  let s=freshSplit(cfg);let last:ReturnType<typeof splitAfterTrade>|null=null;
  for(let i=0;i<cfg.maxRecoveryLosses;i+=1){last=lose(s,splitStake(s,cfg,R));s=last.state;}
  expect(last?.event).toBe('gave-up');expect(s.deficit).toBe(0);expect(s.writtenOff).toBeGreaterThan(0);expect(splitStake(s,cfg,R)).toBe(1);
 });
 it('gives up when the loss passes maxDeficit',()=>{
  const c=normalizeSplit({baseStake:1,maxDeficit:2});let s=freshSplit(c);
  s=splitAfterTrade(s,c,1,-1).state;const r=splitAfterTrade(s,c,1.4,-1.4);expect(r.event).toBe('gave-up');
 });
 it('falls back to base when the payout ratio is unknown',()=>{const s=lose(freshSplit(cfg),1).state;expect(splitStake(s,cfg,0)).toBe(1);});
});
