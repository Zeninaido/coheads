import { writeEvent } from '../../../core/src/sharedLedger';
const root = process.argv[2];
const P = 'Coheads開発';
const old = [
  { id: 'aaaaaaaa-0000-4000-8000-000000000001', at: '2026-11-26T03:00:00.000Z', label: 'M3 で公開する条件', validFrom: '2026-11-26',
    text: 'Windows での確認、Word と PDF を読めること、L3 の全項目を Mac と Windows の両方で合格することを、M3 で公開する条件に入れる',
    reason: '企業ではほとんどが Windows のため', source: '受け入れ条件（11/26 の決定）' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000002', at: '2026-11-29T03:00:00.000Z', label: 'ChatGPT 対応', validFrom: '2026-11-29',
    text: 'ChatGPT アプリの中の Node で動くと確かめられたら、承認ページに「ChatGPT で使う」タブを作り、ボタン1つで設定を書く',
    reason: 'ChatGPT アプリが中に Node を持っていて、別の Node を入れずに済みそうだったため', source: 'ChatGPT アプリでの確認の手順（#21）' },
];
for (const o of old) {
  writeEvent(root, { v: 1, type: 'proposed', at: o.at, by: 'Hiroto', decisionId: o.id, projectId: P, topicKey: `topic.${o.label}`, label: o.label,
    value: { type: 'text', text: o.text }, validFrom: o.validFrom, sources: [{ adapterId: 'conversation', uri: o.source }], reason: { text: o.reason } } as any);
  writeEvent(root, { v: 1, type: 'approved', at: o.at.replace('03:00:00', '03:05:00'), by: 'Hiroto', decisionId: o.id });
}
