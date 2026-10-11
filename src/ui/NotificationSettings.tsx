"use client";
import { useEffect, useState } from "react";
import type { AppSnapshot } from "../contracts/domain";
export function NotificationSettings({snapshot,disabled,onSubmit}:{snapshot:AppSnapshot;disabled:boolean;onSubmit:(payload:Record<string,unknown>)=>void}) {
  const [timezone,setTimezone]=useState(snapshot.state.timezone),[settings,setSettings]=useState(snapshot.state.notification_settings);
  const [configured,setConfigured]=useState<boolean|null>(null);
  useEffect(()=>{let active=true;void fetch("/api/notifications",{cache:"no-store"}).then(async r=>{if(!r.ok)throw new Error();const data=await r.json();if(active)setConfigured(data.webhook_configured===true);}).catch(()=>{if(active)setConfigured(false);});return()=>{active=false;};},[]);
  return <form className="lp-form" onSubmit={e=>{e.preventDefault();onSubmit({timezone,notification_settings:{...settings,webhook_url:null}});}}><label className="lp-field"><span>表示タイムゾーン</span><input required disabled={disabled} value={timezone} onChange={e=>setTimezone(e.target.value)}/></label>
    <label className="lp-field"><span>朝の確認のタイムゾーン</span><input required disabled={disabled} value={settings.timezone} onChange={e=>setSettings({...settings,timezone:e.target.value})}/></label>
    <label className="lp-field"><span>通知経路</span><select disabled={disabled} value={settings.channel} onChange={e=>setSettings({...settings,channel:e.target.value as "webhook"|"local_preview"})}><option value="local_preview">アプリ内の一覧だけ</option><option value="webhook">Webhookで件数を送る</option></select></label>
    <p>Webhookの接続先はサーバーで設定します。件数とTodayへのリンクだけを送ります。送信先での受付とiPhoneへの到達は別に確認してください。</p>
    <p role="status">Webhookのサーバー設定：{configured===null?"確認中":configured?"設定済み（端末到達は未確認）":"未設定・確認できません"}</p>
    <label className="lp-checkbox"><input type="checkbox" checked={settings.enabled} disabled={disabled} onChange={e=>setSettings({...settings,enabled:e.target.checked})}/>この経路で朝の確認を有効にする</label>
    <label className="lp-field"><span>確認時刻</span><input type="time" required disabled={disabled} value={settings.send_time} onChange={e=>setSettings({...settings,send_time:e.target.value})}/></label>
    <button className="lp-button" disabled={disabled||(settings.channel==="webhook"&&settings.enabled&&configured!==true)}>設定を保存</button></form>;
}
