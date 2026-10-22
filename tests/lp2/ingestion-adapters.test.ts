import { describe,it,expect } from 'vitest';
import { fileCandidates,maximumFileRows,shortTextCandidate } from '../../src/features/lp2/ingestion/adapters';
describe('local bounded adapters',()=>{
  it('keeps quantity unknown and never infers stock from a date',()=>{expect(shortTextCandidate('米 500円','2026-10-20')).toMatchObject({kind:'purchase',content:{lines:[{amount:500,quantity:null,stock_effect:'none'}]}});expect(shortTextCandidate('よく分からない原文',null)).toBeNull();});
  it('turns every CSV row into its own unmatched payment candidate without manufacturing an expense',()=>{
    const rows=fileCandidates('external_id,revision,amount,paid_on\npay1,2,600,2026-10-20\npay2,1,400,','log.csv');
    expect(rows.map(r=>({external_id:r.external_id,revision:r.revision,candidate:r.candidate}))).toEqual([{external_id:'pay1',revision:'2',candidate:{kind:'payment',amount:600,paid_on:'2026-10-20',transaction_id:null,account_id:null}},{external_id:'pay2',revision:'1',candidate:{kind:'payment',amount:400,paid_on:null,transaction_id:null,account_id:null}}]);
    expect(rows[1].raw).toBe('external_id,revision,amount,paid_on\npay2,1,400,');
  });
  it('retains stable identity for structured input and refuses a whole file instead of truncating or misreading it',()=>{
    expect(fileCandidates('{"external_id":"r1","revision":"1","candidate":{"kind":"activity"}}','test.json')[0].external_id).toBe('r1');
    expect(fileCandidates('[{"external_id":"a"},{"external_id":"b"}]','test.json').map(r=>r.external_id)).toEqual(['a','b']);
    expect(()=>fileCandidates(JSON.stringify(Array.from({length:maximumFileRows+1},(_,i)=>({external_id:String(i)}))),'big.json')).toThrow(`${maximumFileRows}件まで`);
    expect(()=>fileCandidates('a,b\n1,2\n3,4','test.csv')).toThrow('見出し');
    expect(()=>fileCandidates('external_id,revision,amount,paid_on\np1,1,600,2026-10-20\np2,1,abc,','test.csv')).toThrow('3行目');
    expect(()=>fileCandidates('external_id,revision,amount,paid_on\n"p1",1,600,','test.csv')).toThrow('引用符');
  });
});
