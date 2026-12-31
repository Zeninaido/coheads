# 公開インターフェース v0

外部の人がアダプターを書くときの土台になる、公開インターフェースの初版。M1〜M2の間は変更してよく、M3の公開時に凍結する。型はTypeScriptで示し、実装時にJSON Schemaを生成する。

> このファイルが正本。2026-11-26 に Claude Docs「共通セカンドブレイン｜技術・機能仕様 v0.2」のタブ「インターフェース v0」から移した。変更はここで行い、理由は [spec-changes.md](../spec-changes.md) に SC 番号つきで残す。実装の型は `core/src/types.ts`。

## 1. 基本の型

```ts
type ISODate = string;      // "2026-11-24"
type ISODateTime = string;  // "2026-11-24T15:10:00+09:00"

type Classification = 'public' | 'internal' | 'confidential' | 'restricted';

type SubjectRef =
  | { type: 'user'; id: string }
  | { type: 'group'; id: string }
  | { type: 'service'; id: string };  // 取り込み処理、ハーネスのフックなど

type ResourceRef =
  | { type: 'workspace'; id: string }
  | { type: 'project'; id: string }
  | { type: 'source'; id: string };

interface Workspace {
  id: string;
  kind: 'personal' | 'team';
  name: string;
}

interface Project {
  id: string;
  workspaceId: string;
  name: string;
  aliases: string[];  // 「A社」「エー社」「株式会社A」など
  defaultClassification: Classification;
}
```

案件の関係者（試し実装で追加）。担当者名だけの依頼から案件を特定するために使う。照合はサーバー側だけで行い、ツールの説明文には載せない。照合するのは、依頼した人が参照できる案件の関係者だけ。同じ名前が複数の案件にいるときは案件を決めず、確認を促す注意を返す。

```ts
interface ProjectContact {
  projectId: string;
  name: string;           // 例 "田中"（2文字以上）
  organization?: string;  // 例 "株式会社エー 情報システム部"
}
```

| 機密区分 | 意味 |
| --- | --- |
| public | 社外に出してよい |
| internal | 社内であれば共有してよい |
| confidential | 案件の関係者だけで扱う |
| restricted | 特定の人だけで扱う |

## 2. 権限

権限は「主体・関係・対象」の組で持つ。v0で使うのは案件単位の3種類だけだが、関係と対象の種類を増やすだけで、自由な割り振りに広げられる。

```ts
interface RelationTuple {
  subject: SubjectRef;
  relation: string;  // v0では 'admin' | 'member' | 'approver'
  resource: ResourceRef;
}
```

| 関係 | 対象 | できること |
| --- | --- | --- |
| admin | workspace | 情報源・メンバー・案件の設定 |
| member | project | 案件の情報をAI経由で参照する。決定の候補を出す |
| approver | project | 候補を承認・却下する |

- 個人ワークスペースでは、本人がadmin・member・approverを兼ねる。
- 検索の段階で権限を効かせるため、コアは問い合わせの前に「この人が見られる案件」を求め、入力側アダプターにはその案件だけを渡す。
- 将来の拡張例：案件の一部の資料だけ、特定の決定だけ、グループ単位の割り振り。この形はOpenFGAなどZanzibar系の権限エンジンと同じ考え方なので、必要になれば判定部分を置き換えられる。

## 3. 決定台帳

```ts
type DecisionStatus = 'candidate' | 'approved' | 'on_hold' | 'rejected' | 'retired';

type DecisionValue =
  | { type: 'money'; amount: number; currency: string;  // 例 currency: 'JPY'
      period?: 'monthly' | 'yearly' | 'one_time';   // 課金の単位（試し実装で追加）
      tax?: 'excluded' | 'included' }                // 税の扱い（試し実装で追加）
  | { type: 'number'; value: number; unit?: string }
  | { type: 'date'; date: ISODate }
  | { type: 'text'; text: string };

interface SourceRef {
  adapterId: string;
  uri: string;
  title?: string;
  updatedAt?: ISODateTime;
}

interface Decision {
  id: string;
  workspaceId: string;
  projectId: string;
  topicKey: string;        // 論点キー。同じ論点の決定どうしを結ぶ（例 "proposal.price"）
  label: string;           // 表示名（例 "提案価格"）
  value: DecisionValue;
  status: DecisionStatus;
  retiredReason?: 'superseded' | 'expired';
  validFrom?: ISODate;
  validTo?: ISODate;       // 空なら現行
  recordedAt: ISODateTime;
  recordedBy: SubjectRef;
  approvedBy?: SubjectRef;
  approvedAt?: ISODateTime;
  sources: SourceRef[];
  classification: Classification;
  supersedes?: string;     // 置き換えた決定のID
}

interface DecisionEvent {
  decisionId: string;
  at: ISODateTime;
  by: SubjectRef;
  type: 'proposed' | 'approved' | 'rejected' | 'put_on_hold' | 'retired' | 'shared_to_team';
  note?: string;
}

interface OpenItem {
  projectId: string;
  topicKey: string;
  label: string;   // 例 "納期"。資料から読んだものは "資料の記載"
  note?: string;   // 例 "顧客の稼働日程が未確定"
  source?: { docId: string; title: string; date: ISODate; line: string }; // 資料から読んだとき：該当行と出典（SC-27）
}
```

規則：

- 台帳は追記のみとする。状態の変更は`DecisionEvent`として記録し、過去の状態を後から再現できるようにする。
- 同じ案件・同じ論点キーで、承認済みかつ有効期間内の決定は常に1件だけとする。新しい決定が承認されると、古い決定はretired（superseded）になる。
- 候補（candidate）は、Context Packの「現行」に入れない。
- 個人からチームへの共有では、チーム側に新しいcandidateを作る。元の個人の決定は動かさない。
- 「現行」は状態ではなく有効期間で判定する（試し実装で追加）。状態は台帳上の扱い、有効期間は業務上の適用を表す。承認済みで適用日前の決定があるときも、その日時点で有効な値を正しく返すため。

共有フォルダに台帳を置くお試しの形（SC-12）では、`DecisionEvent` に当たる記録を `<フォルダ>/.coheads/events/` に1件1ファイルで書く（`core/src/sharedLedger.ts` の `LedgerEvent`）。

承認する人の変更も、同じ場所に1件1ファイルで書く（SC-22）。`{ v: 1, type: 'approver_added' | 'approver_removed', at, by, name }`。一覧は `team.json`（あれば）を最初の値として、変更を時刻順に当てて求める。承認は、その時刻の一覧で確かめる。一覧が空の間は、メンバー全員が承認でき、一覧を変えられる。空の一覧に人を加えると、加えた人（`by`）も一覧に入る。1人でも載ったら、承認と一覧の変更は載っている人だけができる。

各メンバーが使っている版も、同じ場所に1件1ファイルで書く（SC-24）。`{ v: 1, type: 'version_used', at, by, version }`。メンバーと版ごとに1件だけ書く。

知らない `type`（または `v` が 1 でない）記録は、新しい版が書いたものとして飛ばし、利用者に更新を促す。読める版になったら、最初から再生する。

Context Control Planeの構成との対応：

| CCP | 決定台帳 |
| --- | --- |
| DECISIONS | approvedの決定 |
| OPEN | OpenItem（SC-23 で、on_hold の決定は使わないことにした。確定していない記載は OpenItem に入れる） |
| 受信箱 | candidateの決定 |
| NOW | v0では扱わない（案件の「現在の焦点」として後で検討） |

## 4. Context Pack

```ts
interface ContextPack {
  schema: 'context-pack/v0';
  requestId: string;
  generatedAt: ISODateTime;
  workspaceId: string;
  project?: { id: string; name: string; matchedBy: 'alias' | 'hint' | 'search' | 'contact' };
  unknownProject?: { given: string; known: string[] }; // 指定された名前の案件がないとき（SC-50）。ほかの項目は空
  current: DecisionView[];   // 承認済みで有効なもの
  previous: DecisionView[];  // 失効した旧決定（関係するものだけ）
  open: OpenItem[];          // 未確定の事項
  documents: AnnotatedDocument[];
  unavailableSources: { adapterId: string; reason: string }[];
  cautions: string[];        // 例 "納期を確定事項として書かない"
  conflicts?: MoneyConflict[]; // 資料どうしの金額の食い違い（試し実装で追加、SC-17）
  dateConflicts?: DateConflict[]; // 資料どうしの納期・稼働日の食い違い（SC-42）。決定の記録がある話題は出さない
  docCandidates?: DocCandidate[]; // 現行と違う金額を「決定」と承認者つきで書いた新しい資料（SC-27）。承認されるまで現行にならない
  history?: { entries: HistoryEntry[]; omitted: number }; // 経緯を聞かれたときだけ（SC-29）。古い順
  citation: string;          // 出典の表示。データとして渡し、AIへの指示文にはしない（試し実装で変更）
  memoryLine?: string;       // 答えの最後に添える「チームの記録から：…」の1行（SC-32）。何も見つからなければなし
  ceiling: Classification;   // この出力先に渡した上限
  truncated: boolean;        // 分量の上限で省いたものがあるか
}

interface DecisionView {
  id: string;
  label: string;
  value: DecisionValue;
  status: DecisionStatus;
  validFrom?: ISODate;
  validTo?: ISODate;
  approvedAt?: ISODateTime;
  sources: SourceRef[];
  reason?: DecisionReason;                 // SC-30
  outcomeNote?: string;                    // SC-53。承認した人のコメント
  retiredReason?: 'superseded' | 'expired'; // SC-39。expired は置き換えなしで終わらせたもの
}

interface AnnotatedDocument {
  id: string;          // get_documentで本文を取るためのID。手元のファイルの場所は渡さない（試し実装で追加）
  source: SourceRef;
  snippet: string;
  annotations: Annotation[];
}

interface Annotation {
  kind: 'superseded_value' | 'unapproved' | 'stale' | 'conflict';
  decisionId?: string;
  message: string;  // 例 "この文書の価格100,000円は11/24の承認で失効。現行は120,000円"
}
```

資料どうしの食い違い（試し実装で追加、SC-17・SC-18）：

```ts
interface MoneyConflict {
  label: string;                                    // 例 "金額（価格・見積）"、"金額（保守料）"
  topic: MoneyTopic;                                // 話題ごとに1つ。承認済みの金額がある話題は出さない（SC-41）
  values: { amount: number; mentions: MoneyMention[] }[];
  latest: MoneyMention;                             // 最も新しい記載（旧い値としての記載を除く）
  draft?: CandidateDraft;                           // 最も新しい記載が「決定」なら、候補の下書き
}

interface MoneyMention {
  amount: number;
  docId: string;       // doc:...
  title: string;
  updatedAt: ISODate;
  line: string;        // 金額が書かれた行
  signal?: 'decided' | 'undecided' | 'old' | 'quoted';  // 書きぶり
  topic: MoneyTopic;   // 金額が書かれた句の話題（なければ上の行＝見出しの話題、それもなければ price）
}

type MoneyTopic = 'price' | 'maintenance' | 'initial' | 'expenses';  // 価格／保守料／初期費用／経費（SC-41）

interface DateConflict {                            // SC-42
  label: string;                                    // "納期"、"稼働日"
  topic: DateTopic;
  values: { span: DateSpan; mentions: DateMention[] }[];  // 新しい順
  latest: DateMention;                              // 最も新しい記載（旧い値・引用を除く）
}

interface DateMention {
  span: DateSpan;
  docId: string; title: string; updatedAt: ISODate; line: string;
  signal?: 'decided' | 'undecided' | 'old' | 'quoted';
  topic: DateTopic;
  approverInDoc?: string;  // 「決定」と書かれた行で、資料に「承認者：」があるとき
}

type DateTopic = 'delivery' | 'golive';  // 納期（納期・納品・納入・引き渡し）／稼働日（稼働・本番開始・リリース・利用開始）
interface DateSpan { from: ISODate; to: ISODate; text: string }  // 3月＝3/1〜3/31、3月末＝3/31、下旬＝21日〜末。text は "2027年3月末" の形

interface CandidateDraft {
  projectId: string;
  label: string;
  amount: number;
  period?: 'monthly' | 'yearly' | 'one_time';
  tax?: 'excluded' | 'included';
  validFrom?: ISODate;
  sourceDocId: string;
  sourceTitle: string;
  approverInDoc?: string;  // 資料に書かれた承認者。記録の参考で、承認ではない
}
```

チームのメモ（SC-31）：

```ts
// save_note({ project, title, body, date?, confirmed? })
//   confirmed がない：保存せず、保存される文面を返す。confirmed: true：<資料フォルダ>/<案件>/<日付>-メモ-<題>.md に書く（上書きしない）。
//   ファイルの頭：title、date、「残した人：<名前>（AI との会話から、<時刻> に残した）」、決定ではないことの一文。
```

ひとことメモと、意味で探す（SC-37）：

```ts
// jot({ text, kind?: '思いつき'|'学び'|'資料の要点'|'メモ', project? })
//   確認なしで、すぐ <資料フォルダ>/<案件>/<日付>-メモ-［種類］<一言>.md に書く（save_note と同じ形）。案件が1つなら project は省ける。
// search_memory({ query, project? })
//   project を渡すとその案件だけから探す。省くと全案件から探し、案件ごとに分けて返す（SC-52）。
//   メモと資料を、意味（ベクトル）と言葉の一致の両方で探し、順位を合わせて上位5件を返す。
//   各件に old（旧い理由）と、その理由の今の決め事を付ける。旧いのは次のとき：
//   - 現行でない金額を書いている（get_context の注釈と同じ規則）
//   - 決め事と同じ件（意味が近い）で、その決め事より前の日付
//   - 置き換えられた決め事のほうに、今の決め事より近い
//   「同じ件（意味が近い）」は、案件のメモと決め事が8件以上なら、その平均を引いてから比べて 0.15 以上（SC-40）。
//   8件より少なければ、そのままの近さで 0.86 以上。
interface MemoryHit { docId: string; projectId: string; title: string; date: string; snippet: string;
  old: string[]; current: { label: string; value: string; decidedOn: string }[] }
// ベクトルは memory_vectors（doc_id, model, stamp, vec real[]）に持つ。モデルは手元で動く multilingual-e5-small（量子化）。
// 初めて使うときに <保存場所>/models に取ってくる。取ってくるまでは言葉の一致だけで探し、そう伝える。
```

決定の理由（SC-30）：

```ts
interface DecisionReason {
  text: string;     // 会話や資料に理由として書かれたことだけ。作らない
  docId?: string;   // 資料に書かれていれば doc:...
  title?: string;
}
// Decision と DecisionView に reason?: DecisionReason。共有フォルダの proposed の記録にも reason（任意、v は 1 のまま）。
// propose_decision に reason（任意）。project は案件ID・案件名・別名のどれでもよい。
```

置き換えなしで終わらせる（SC-39、O-01、#10）：

```ts
// 台帳：expire(decisionId, approverId, endDate, note?)。承認する人だけ。承認済みの決定を status 'retired'、
// retiredReason 'expired'、validTo = endDate（この日から無効）にする。decision_events に 'expired'。
// 共有フォルダの記録：{ v: 1, type: 'expired', at, by, decisionId, validTo, note? }。v は 1 のまま（前の版は「新しい版の記録」として数え、更新を促す）。
// Context Pack：同じ件に現行の決定がなければ previous に入る（retiredReason 'expired'）。
```

終わっていそうな決定（SC-55）：

```ts
interface EndSuggestion { at: ISODateTime; by: SubjectRef; source: SourceRef; endedOn?: ISODate } // source.quote に根拠の元の文
// Decision に endSuggested?: EndSuggestion、endKept?: { at, by, seen: string[] }（人が「まだ続いている」とした記録と、そのとき見た根拠）。
// 台帳：suggestEnd(decisionId, { by, source, endedOn? })＝メンバー。keepGoing(decisionId, approverId)＝承認する人だけ。どちらも status は 'approved' のまま。
// 終わらせるのは expire だけ。
// 共有フォルダの記録：{ v: 1, type: 'end_suggested', at, by, decisionId, source, endedOn? }、{ v: 1, type: 'end_kept', at, by, decisionId }。
// suggest_end({ project, label, source, quote, ended_on? })：source と quote は必須。承認済みの決定の名前（label）で指す。
// Context Pack：maybeEnded?: { label, why }[]（終わっていそうな現行の決定）、conditional?: string[]（期限や条件つきの現行の決定の名前）。
```

1件に1つの決め事と、分けて置き換える（SC-47、#82）：

```ts
// propose_decision：text に複数の決め事（箇条書き2つ以上、「／」で並べた節、3つ以上の文、「〜は〜とし、〜は〜とする」）が
// 入っていたら記録せず、「分けて出し直して」と返す（oneDecision.ts の severalDecisions）。金額の候補は見ない。
// propose_decision に replaces?: string[]（置き換える現行の決定の名前。論点が違うときだけ）。共有フォルダの proposed にも replaces（決定のID、任意）。
// 同じ論点の現行の決定に複数の決め事が入っていて、replaces がないときは記録せず、変える決め事・変えない決め事を
// それぞれ replaces 付きの候補にするよう返す。
// Decision に replaces?: string[]（候補）と replacedBy?: string[]（置き換えられた決定）。
// 台帳：候補の承認・却下のあと、replaces に挙がった決定は、それを挙げる候補が1件も待っておらず、1件以上承認されたとき、
// retiredReason 'superseded'、validTo = 承認された候補の適用日の遅いほう、replacedBy = 承認された候補 で置き換わる。
// 台帳：replace(decisionId, approverId, replacedBy[], validTo?, note?)。承認済みの決定を、同じ案件の承認済みの決定（論点は別）で置き換える。削除しない。
// 共有フォルダの記録：{ v: 1, type: 'replaced', at, by, decisionId, replacedBy, validTo?, note? }。前の版は「新しい版の記録」として数える。
// 承認ページ：まとめての承認・却下は、各候補の「選ぶ」にチェックしたものだけ（最初は何も選ばれていない）。候補に「置き換える現行の決定」を出す。
```

案件を作る、まとめて登録する、決めた日（SC-51）：

```ts
// create_project({ name })：資料フォルダの中に案件のフォルダを作る。もうあれば作らず、その名前を返す。デモでは出さない。
// propose_decisions({ project, candidates: [...] })：candidates の1つずつを、propose_decision と同じ決まりで別々の候補にする（20件まで）。
//   記録しなかったものは理由を返し、ほかの候補は記録する。承認待ちに同じ案件・論点・内容の候補があれば、二重には記録しない。
// propose_decision(s) に decided_on（決めた日、任意）。Decision と DecisionView に decidedOn?: ISODate。共有フォルダの proposed にも decidedOn（任意、v は 1 のまま）。
//   validFrom（いつから効くか）、approvedAt（チームで承認した時刻）とは別。AI には「<決めた日>に決定、<適用開始日>から有効」と渡す（同じ日なら省く）。
// severalDecisions：英数字どうしをつなぐ「/」（PO/QA、iOS/Android、12/1）は、決め事の並びと見ない。
// 共有フォルダ：案件のフォルダより先に届いた記録は、フォルダが来たときに読み直す。
```

承認の理由とコメント（SC-53）：

```ts
type DecisionOrigin = 'ai' | 'person';   // AI が会話や資料から拾った／人が出した
// Decision に origin?: DecisionOrigin と outcomeNote?: string（承認・却下した人のコメント、300字まで）。前の記録にはない。
// 候補の SourceRef に quote?: string（根拠の元の文）。
// propose_decision(s) に raised_by?: 'ai' | 'person'（省略時 ai）と quote。
//   ai：source と quote が必須。source が doc: なら、quote が資料の本文になければ記録しない。person：必須なし（SC-54）。
// 共有フォルダの記録（v は 1 のまま、どれも任意）：proposed に origin、approved に note（rejected の note は前からある）。
// 台帳：approve(decisionId, approverId, at?, note?)。コメントはいつも任意（SC-54）。
```

これまでの経緯（SC-29）：

```ts
interface HistoryEntry {
  date: ISODate;   // 決定は承認した日、候補は記録した日、資料は資料の日付
  kind: 'decision' | 'candidate' | 'rejected' | 'document';
  text: string;    // 例 "チームの決定（提案価格）：月額120,000円（税別）（佐藤が承認、2026-11-24から有効）"
  source?: { docId?: string; title?: string };
}
```

- 依頼に「経緯」「これまで」「今まで」「引き継」「背景」「経過」「振り返」「履歴」などがあるときだけ作る。ほかの依頼では作らない（いつもの返答を短く保つ）。
- 決定（承認済み・置き換えられたもの）、承認待ちの候補、却下された候補、案件の資料すべて（出力先の上限の範囲内）を、日付の古い順に並べる。同じ日は、決定 → 却下 → 候補 → 資料の順。
- 資料は、新しいものから12件まで、決定・理由・未確定などが書かれた要点の行（3行まで）を添える。それより古い資料は題名だけ。全体で40件を超えたら、古いものから省き、省いた数を書く。

資料から読む候補と未確定の事項（SC-23 の方針、SC-27 で実装）：

```ts
interface DocCandidate {
  projectId: string;
  topicKey: string;
  current: Decision;      // 置き換える相手（承認済みの現行の金額）
  draft: CandidateDraft;  // 資料の金額・単位・税・有効日・出典・資料に書かれた承認者
  line: string;           // 「決定」と書かれた該当行
  docDate: ISODate;
}
```

- 候補にするのは、次がすべてそろう行だけ。確定の言葉（承認・決定・確定・改定する・合意）があり、「案」「検討」「保留」などの未決の言葉がない。同じ資料に「承認者：」がある。資料の日付が、現行の金額が承認された日以降。金額が、その論点でチームが記録したことのない値。論点ごとに最も新しい1件。
- 資料から読んだ候補は、台帳に書かない（共有フォルダにも書かない）。承認ページで承認する人が「承認する」か「候補にしない」を押したときに、`proposed`（根拠はその資料）と `approved`／`rejected` を続けて書く。その資料のその金額は、以後は出ない。
- 未確定の事項：資料の行のうち「保留」「検討」「未定」「確定できない」「（案）」などを含むもの。見出しの行は除く。金額の話の行は、決着したら除く（同じ日以降に「決定」の記載がある、その金額をチームが記録した、その論点がその日以降に承認された）。新しいものから3件まで。

規則：

- 出力先の上限を超える機密区分のものは、Context Packを作る段階で除く。出力側で隠すのではない。
- 案件が特定できないときは`project`を空にし、決定も文書も返さない。フックはこのとき何も差し込まない。
- 分量の上限を超えたら`truncated`をtrueにする。
- 食い違いは、案件に承認済みの金額の決定がないときだけ返す。承認済みの決定があるときは、決定と資料への注釈で足りる。

## 5. 入力側アダプター

```ts
interface SourceAdapter {
  id: string;
  kind: 'folder' | 'gbrain' | 'rag' | 'semantic' | string;
  capabilities: {
    scopeByProject: boolean;  // 案件で絞った検索ができるか
    changeFeed: boolean;      // 変更を通知できるか
  };
  search(q: SourceQuery): Promise<SourceResult[]>;
  health(): Promise<{ ok: boolean; detail?: string }>;
}

interface SourceQuery {
  text: string;
  projectIds: string[];      // コアが権限で絞った後の案件だけ
  limit: number;
  locale: 'ja' | 'en';
  ceiling: Classification;   // 出力先の上限。機密区分の絞り込みも問い合わせの段階で行う（試し実装で追加）
}

interface SourceResult {
  source: SourceRef;
  snippet: string;
  projectId: string;
  classification?: Classification;
  score?: number;
}
```

`scopeByProject`がfalseのアダプターは、管理者が「この情報源はこの案件のもの」と対応づけた場合にだけ、その案件の検索に使う。

## 6. 出力側

```ts
interface DestinationProfile {
  id: string;               // 例 "claude-team", "chatgpt-plus", "copy"
  ceiling: Classification;  // 渡してよい上限
}

interface OutputRenderer {
  id: 'mcp' | 'rest' | 'copy' | 'hook' | string;
  render(pack: ContextPack): { format: 'json' | 'markdown' | 'text'; body: string };
}
```

## 7. コアのAPI

| メソッド | パス | 内容 |
| --- | --- | --- |
| POST | /v0/context | 依頼文と出力先からContext Packを返す |
| POST | /v0/candidates | 決定の候補を登録する（取り込み処理、ハーネスのフックなど） |
| POST | /v0/decisions/{id}/approve | 候補を承認する（approverのみ） |
| POST | /v0/decisions/{id}/reject | 候補を却下する（approverのみ） |
| POST | /v0/decisions/{id}/share | 個人の決定をチームへ候補として共有する |
| GET | /v0/projects/{id}/decisions | 案件の決定を一覧する |

MCPのツール（v0）：

- `get_context`（依頼文、案件のヒント）→ Context Pack
- `get_document`（資料のID）→ 本文。本文の取得も、権限と機密区分の確認を通る。資料がない場合と見る権限がない場合は、同じ返答にする（試し実装で追加）
- `propose_decision`（案件、論点、値、出典、置き換える決定）→ 候補として登録する。1件に1つの決め事だけ（SC-47）。出典に資料ID（`doc:`）を渡すと、資料の題名つきで記録する（試し実装で追加、SC-18）

AIからは承認できないようにする。承認を人の判断として残すため。

サーバーの説明では、メールやドライブを探す前に`get_context`を呼ぶよう、また台帳が過去の会話や記憶より新しいことを、AIに依頼する。案件名は、既定ではサーバーとツールの説明に載せない（SC-45。SB_NAME_CEILING=internal で社内・公開の案件を載せる）。

## 8. アクセスログ（試し実装で追加）

AIからの呼び出しを、中身ごとすべて記録する。履歴を残さないチャット（シークレットなど）でも、後から「何を渡したか」を確かめるため。

```ts
interface AccessLogEntry {
  seq: number;
  at: ISODateTime;
  userId: string;
  destination: string;   // 出力先のID
  tool: string;          // 例 "get_context"
  request: unknown;      // 呼び出しの引数
  projectId?: string;    // 特定した案件
  returned: unknown;     // 返したものの要約（決定、資料のIDなど）
}
```
