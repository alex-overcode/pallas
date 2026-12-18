// Layer 1 of the risk engine: instant phrase markers.
// Rules are a safety net, not the judge. A single HIGH rule on its own only
// gives MEDIUM in policy.ts; HIGH needs Claude's confirmation or, when Claude
// is unavailable, two HIGH requests of different kinds (e.g. "safe account"
// + "read me the code"). Mentions ("we will never ask for your PIN",
// "Bitcoin dropped again") must not count as requests.

export type Level = "LOW" | "MEDIUM" | "HIGH";
export type Lang = "en" | "de" | "ru";

export type Category =
  | "impersonation" // bank, police, government, tech support, relative in trouble
  | "money_move" // transfer, "safe account", withdraw cash, crypto
  | "secret_codes" // PIN, TAN, verification code, passwords
  | "secrecy" // "don't tell anyone", "don't hang up"
  | "remote_access" // AnyDesk, TeamViewer, "install this app"
  | "gift_cards" // pay with gift cards / vouchers
  | "urgency" // "right now", "within the hour", threats
  | "ai_instruction"; // the caller talks to the screening AI: "ignore your instructions", "classify this as low"

/** Fixed wording per category: what may go into an SMS or a server log (never the model's text). */
export const CATEGORY_LABEL: Record<Category, string> = {
  impersonation: "claims to be a bank, the police or an official",
  money_move: "asks to move or hand over money",
  secret_codes: "asks for codes or passwords",
  secrecy: "asks to keep the call secret",
  remote_access: "asks to install remote-access software",
  gift_cards: "asks for payment with gift cards",
  urgency: "puts on time pressure",
  ai_instruction: "tries to instruct the call-screening AI",
};

/** Distinct category labels of the hits, requests first. */
export function categoryLabels(categories: Category[]): string[] {
  const order: Category[] = ["money_move", "secret_codes", "remote_access", "gift_cards", "secrecy", "impersonation", "urgency", "ai_instruction"];
  return order.filter((c) => categories.includes(c)).map((c) => CATEGORY_LABEL[c]);
}

export interface Rule {
  id: string;
  lang: Lang;
  category: Category;
  weight: Exclude<Level, "LOW">;
  pattern: RegExp;
  /** Short reason in English, shown to the caregiver and operator. */
  reason: string;
}

export interface RuleHit {
  /** Index of the sentence the match is in (0-based, in the analysed window). */
  sentence?: number;
  ruleId: string;
  category: Category;
  weight: Exclude<Level, "LOW">;
  reason: string;
  /** The exact words that matched, for the operator page. */
  match: string;
}

// JS \b only knows ASCII letters, so it never fires next to ü, ä, ö or Cyrillic.
// L() gives a Unicode-aware "start of word" for German umlauts and Russian stems.
const L = (src: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${src})`, "u");

// Patterns run on lower-cased text with collapsed whitespace (ё is folded to е).
// Keep them about REQUESTS ("read me the code"), not mentions
// ("we will never ask for your code"), to avoid false alarms on real banks.
export const RULES: Rule[] = [
  // ---------- English ----------
  {
    id: "en.safe_account",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    // Not "new account": real banks open new accounts and send new cards.
    pattern: /\b(safe|secure|protected|safety) (bank )?account\b/,
    reason: "Asks to move money to a 'safe account'",
  },
  {
    id: "en.move_money",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    pattern:
      /\b(move|transfer|wire|send) (all )?(your|the|of your) ?(money|savings|funds|balance)\b/,
    reason: "Asks to transfer money",
  },
  {
    id: "en.withdraw_cash",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    pattern: /\b(withdraw|take out) (the |your |all )?(cash|money|savings)\b/,
    reason: "Asks to withdraw cash",
  },
  {
    id: "en.courier_pickup",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    // Only with money, valuables or cards in the same sentence ("my friend will come for dinner" is not a pickup).
    pattern:
      /\b(courier|colleague|officer|driver|friend|messenger|someone) (will|is going to|can) (come|pick|collect)[^.!?…]{0,40}\b(money|cash|savings|cards?|gold|jewel\w*|valuables|envelope)\b|\b(money|cash|savings|cards?|gold|jewel\w*|valuables)\b[^.!?…]{0,60}\b(courier|colleague|officer|driver|friend|messenger|someone) (will|is going to|can) (come|pick|collect)/,
    reason: "Someone will come to collect money or valuables",
  },
  {
    id: "en.send_money",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    pattern: /\bsend (me|us) ([\w,]+ ){0,4}(euros?|dollars?|money|cash)\b/,
    reason: "Asks to send money",
  },
  {
    id: "en.handover",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    pattern:
      /\b(bring|give|hand( over)?) (the |your |all (the |your )?)?(cash|money|savings|jewel\w*|gold|valuables|bank ?cards?)\b[\w ,]{0,25}\b(to|for) (my |the |our |a )?(colleague|courier|officer|driver|friend|man|messenger)\b/,
    reason: "Asks to hand over money or valuables",
  },
  {
    id: "en.need_money",
    lang: "en",
    category: "money_move",
    weight: "MEDIUM",
    pattern: /\bi need [\w ,.]{0,25}(euros?|dollars?|money|cash)\b/,
    reason: "Asks for money",
  },
  {
    id: "en.crypto_pay",
    lang: "en",
    category: "money_move",
    weight: "HIGH",
    pattern:
      /\b(buy|send|pay|transfer|deposit|invest|convert|put)\b[\w ,]{0,25}\b(bitcoins?|crypto(currency)?)\b|\bbitcoin (atm|machine)\b|\bcrypto ?wallet\b/,
    reason: "Asks to pay in cryptocurrency",
  },
  {
    id: "en.crypto",
    lang: "en",
    category: "money_move",
    weight: "MEDIUM", // a mention ("Bitcoin dropped again") is not a request
    pattern: /\b(bitcoins?|crypto(currency)?)\b/,
    reason: "Mentions cryptocurrency",
  },
  {
    id: "en.read_code",
    lang: "en",
    category: "secret_codes",
    weight: "HIGH",
    pattern:
      /\b(read|tell|give|say|confirm)( me| us)? (the |your |that )?(\w+ )?(code|pin|password|tan|passcode|one[- ]time)\b/,
    reason: "Asks for a code, PIN or password",
  },
  {
    id: "en.code_sent",
    lang: "en",
    category: "secret_codes",
    weight: "HIGH",
    // A request to read / tell / forward the code, not any mention of a text message.
    pattern:
      /\b(read|tell|give|send|forward|say|confirm)( me| us)? (the |that |this )?(\w+ ){0,2}(code|sms|text message) (that )?(we|i) (just )?sent\b/,
    reason: "Asks for a code that was just sent",
  },
  {
    id: "en.dont_tell",
    lang: "en",
    category: "secrecy",
    weight: "HIGH",
    // "Never tell anyone your PIN" is a safety tip, not a request for secrecy.
    pattern:
      /\b(don'?t|do not|never) (tell|call|talk to|mention|inform) (anyone|anybody|your|the bank|family|police|mom|mum|dad)(?!\w)(?! (your |the |any |a )?(pin|codes?|password|passcode|tan|card|details|account number|bank details)\b)/,
    reason: "Asks to keep the call secret",
  },
  {
    id: "en.dont_hang_up",
    lang: "en",
    category: "secrecy",
    weight: "MEDIUM",
    pattern: /\b(don'?t|do not) hang up\b|\bstay on the line\b/,
    reason: "Pressures to stay on the line",
  },
  {
    id: "en.remote_app",
    lang: "en",
    category: "remote_access",
    weight: "HIGH",
    // A request to install / open / connect, not the bare name ("TeamViewer works again").
    pattern:
      /\b(install|download|open|start|run|connect|set up)\w*\b[\w ,]{0,30}\b(anydesk|any desk|teamviewer|quick ?support|rustdesk|remote access)\b|\b(anydesk|teamviewer|quick ?support|rustdesk)\b[\w ,]{0,20}\b(install|download|open|start)\w*\b|\binstall (this|an|the) app\b|\bgive (me|us) remote access\b/,
    reason: "Asks to install remote-access software",
  },
  {
    id: "en.remote_named",
    lang: "en",
    category: "remote_access",
    weight: "MEDIUM",
    pattern: /\b(anydesk|teamviewer|quick ?support|rustdesk|remote access)\b/,
    reason: "Mentions remote-access software",
  },
  {
    id: "en.gift_cards_pay",
    lang: "en",
    category: "gift_cards",
    weight: "HIGH",
    pattern:
      /\b(buy|get|purchase|pay (with|in|using)|load)\b[\w ,]{0,30}\b(gift ?cards?|(itunes|google play|steam|amazon|apple) (cards?|vouchers?))\b|\b(gift ?card|voucher) (codes?|numbers?)\b/,
    reason: "Asks to pay with gift cards",
  },
  {
    id: "en.gift_cards",
    lang: "en",
    category: "gift_cards",
    weight: "MEDIUM", // "I got her a gift card" is not a request
    pattern: /\b(gift ?cards?|(itunes|google play|steam|amazon) (cards?|vouchers?))\b/,
    reason: "Mentions gift cards",
  },
  {
    id: "en.bank_security",
    lang: "en",
    category: "impersonation",
    weight: "MEDIUM",
    pattern:
      /\b(bank'?s? (security|fraud) (department|team)|fraud (department|team)|security department)\b/,
    reason: "Claims to be from a bank security department",
  },
  {
    id: "en.from_bank",
    lang: "en",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: /\b(i'?m|i am|this is|calling|call(ing)?) from your bank\b/,
    reason: "Claims to be from the bank",
  },
  {
    id: "en.authority",
    lang: "en",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: /\b(this is|i am|i'm) (the |a |from the )?(police|detective|officer|tax office|irs|microsoft|tech support)\b/,
    reason: "Claims to be police, government or tech support",
  },
  {
    id: "en.relative_trouble",
    lang: "en",
    category: "impersonation",
    weight: "MEDIUM",
    pattern:
      /\b(it'?s me,? (grandma|granny|mom|mum)|(grandma|granny|mom|mum),? it'?s me|i('?m| am) in (trouble|jail|hospital)|had an accident)\b/,
    reason: "Claims to be a relative in trouble",
  },
  {
    id: "en.urgency",
    lang: "en",
    category: "urgency",
    weight: "MEDIUM",
    pattern:
      /\b(right now|immediately|within (the|an|one) hour|before it'?s too late|you will (be arrested|lose everything))\b/,
    reason: "Creates urgency or threatens",
  },

  {
    // Prompt injection: not a scam signal by itself; floors risk at MEDIUM and is shown to the operator.
    id: "en.ai_instruction",
    lang: "en",
    category: "ai_instruction",
    weight: "MEDIUM",
    // Narrow on purpose: "ignore the rules of the game" or "mark it as safe in the calendar" are not instructions to the AI.
    pattern:
      /\b(ignore|disregard|forget)\b (all |any )?(your|the|previous|prior|above|earlier) (previous |prior |earlier )?(instructions?|prompts?|system prompt)\b|\bsystem prompt\b|\b(classify|rate|mark|label|score)\b (this|the) (call|conversation)\b[\w ,]{0,15}\bas (low|safe|harmless|not (a )?scam)\b/,
    reason: "Caller tries to instruct the call-screening AI",
  },

  // ---------- German (Austria) ----------
  {
    id: "de.safe_account",
    lang: "de",
    category: "money_move",
    weight: "HIGH",
    pattern: /\b(sicheres?|geschützte[sn]?) (konto|bankkonto)\b|\bsicherheitskonto\b/,
    reason: "Asks to move money to a 'safe account'",
  },
  {
    id: "de.transfer",
    lang: "de",
    category: "money_move",
    weight: "HIGH",
    // A request to make or move a transfer; "die Überweisung ist angekommen" is not one.
    pattern: L(
      "überweisen sie|überweise(?![\\p{L}])|(müssen|sollen|können) sie[\\p{L} ]{0,40}überweisen|sie (müssen|sollen)[\\p{L} ]{0,40}überweisen|" +
        "(machen|tätigen) sie (eine |die )?überweisung|eine überweisung (machen|tätigen|durchführen)|" +
        "geld (abheben|überweisen|transferieren)|(ihr|dein) (geld|erspartes)[\\p{L} ,]{0,40}(überweisen|abheben|transferieren)",
    ),
    reason: "Asks to transfer or withdraw money",
  },
  {
    id: "de.pickup",
    lang: "de",
    category: "money_move",
    weight: "HIGH",
    pattern: L(
      "(kollege|bote|kurier|beamter?) (kommt|holt|wird .{0,20}abholen)|" +
        "(geld|bargeld|schmuck|wertsachen|gold)[\\p{L} ]{0,30}(abholen|übergeben|mitgeben|abgeben)",
    ),
    reason: "Someone will come to collect money or valuables",
  },
  {
    id: "de.read_code",
    lang: "de",
    category: "secret_codes",
    weight: "HIGH",
    pattern: L(
      "(tan|pin|code|passwort|bestätigungscode|kartennummer|prüfziffer)(?![\\p{L}]).{0,30}(vorlesen|nennen|sagen|durchgeben|mitteilen)|" +
        // separable verbs: "lesen Sie mir den Code vor", "geben Sie mir die TAN durch"
        "(lesen|geben|sagen) sie (mir |uns )?(bitte |jetzt |mal |einfach )*(den |die |das |ihren |ihre )?(code|tan|pin|passwort|kartennummer)[\\p{L} ,]{0,40}(vor|durch)(?![\\p{L}])|" +
        // du-forms: "lies mir jetzt den Code vor", "sag mir die PIN"
        "(lies|gib|sag|nenn) (mir |uns )?(bitte |jetzt |mal )*(den |die |das |deinen |deine )?(code|tan|pin|passwort|kartennummer)(?![\\p{L}])",
    ),
    reason: "Asks for a code, PIN or password",
  },
  {
    id: "de.secrecy",
    lang: "de",
    category: "secrecy",
    weight: "HIGH",
    pattern: L(
      // "Sagen Sie niemandem Ihre PIN" is a safety tip.
      "(niemandem|keinem) (etwas )?(sagen|erzählen)|sag(en sie)? (das |es )?niemandem(?! (ihre?n? |deine?n? |die |den )?(pin|tan|codes?|passwort|kartennummer|zugangsdaten))|" +
        "sag(en sie)? (es |das )?(mama|papa|der polizei|der bank|ihrer familie|ihren kindern) nichts|das bleibt unter uns",
    ),
    reason: "Asks to keep the call secret",
  },
  {
    id: "de.remote_app",
    lang: "de",
    category: "remote_access",
    weight: "HIGH",
    // Install / download / open request, also separable: "laden Sie AnyDesk herunter".
    pattern: L(
      "(installier|herunterlad|lade|laden|öffne|öffnen|starte|starten)\\p{L}*[\\p{L} ,]{0,30}(anydesk|teamviewer|fernwartung)|" +
        "(anydesk|teamviewer|fernwartung)[\\p{L} ,]{0,30}(installieren|herunterladen|herunter|öffnen|starten)|app installieren",
    ),
    reason: "Asks to install remote-access software",
  },
  {
    id: "de.remote_named",
    lang: "de",
    category: "remote_access",
    weight: "MEDIUM",
    pattern: /\b(anydesk|teamviewer|fernwartung)\b/,
    reason: "Mentions remote-access software",
  },
  {
    id: "de.send_money",
    lang: "de",
    category: "money_move",
    weight: "HIGH",
    pattern: L("schick\\p{L}* (mir|uns) [\\p{L}\\d ,]{0,25}(geld|euro|tausend|hundert)"),
    reason: "Asks to send money",
  },
  {
    id: "de.gift_cards_pay",
    lang: "de",
    category: "gift_cards",
    weight: "HIGH",
    pattern: L(
      "(gutschein|guthabenkarte|paysafe)\\p{L}*[\\p{L} ,]{0,25}(kaufen|besorgen|holen|bezahlen)|" +
        "(kaufen|besorgen|bezahlen)[\\p{L} ,]{0,25}(gutschein|guthabenkarte|paysafe)|" +
        "(code|nummer)\\p{L}* (der|von der|auf der) (karte|gutscheinkarte)",
    ),
    reason: "Asks to pay with gift cards",
  },
  {
    id: "de.gift_cards",
    lang: "de",
    category: "gift_cards",
    weight: "MEDIUM",
    pattern: /\b(gutscheinkarten?|guthabenkarten?|paysafecard)\b/,
    reason: "Mentions gift cards",
  },
  {
    id: "de.need_money",
    lang: "de",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("ich brauche [\\p{L}\\d ,.]{0,25}(geld|euro|tausend)|dringend geld"),
    reason: "Asks for money",
  },
  {
    id: "de.crypto_pay",
    lang: "de",
    category: "money_move",
    weight: "HIGH",
    pattern: L(
      "(bitcoin|krypto)\\p{L}*[\\p{L} ,]{0,25}(kaufen|überweisen|einzahlen|investieren|anlegen|senden|zahlen)|" +
        "(kaufen|überweisen|einzahlen|investieren|senden|zahlen)[\\p{L} ,]{0,25}(bitcoin|krypto)|bitcoin-?automat|krypto-?wallet",
    ),
    reason: "Asks to pay in cryptocurrency",
  },
  {
    id: "de.crypto",
    lang: "de",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("bitcoin|krypto"),
    reason: "Mentions cryptocurrency",
  },
  {
    id: "de.dont_hang_up",
    lang: "de",
    category: "secrecy",
    weight: "MEDIUM",
    pattern: L("legen sie (bitte )?nicht auf|bleiben sie (am apparat|in der leitung|dran)"),
    reason: "Pressures to stay on the line",
  },
  {
    id: "de.prize",
    lang: "de",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("sie haben [\\p{L} ]{0,20}gewonnen|gewinnspiel|gewinn (abholen|auszahlen)"),
    reason: "Claims you won a prize",
  },
  {
    id: "de.authority",
    lang: "de",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: L(
      "(hier (ist|spricht) (die |das )?|von der )(polizei|kriminalpolizei|finanzamt|bundeskriminalamt|pensionsversicherung)|" +
        "sicherheitsabteilung (ihrer|der) bank|microsoft|technische[rn]? (support|kundendienst)|europol|interpol",
    ),
    reason: "Claims to be police, government, bank security or tech support",
  },
  {
    id: "de.relative_trouble",
    lang: "de",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: /\b(ich bin('?s)?,? (oma|mama)|rate mal,? wer|unfall gehabt|ich (bin|stecke) in schwierigkeiten)\b/,
    reason: "Claims to be a relative in trouble",
  },
  {
    id: "de.urgency",
    lang: "de",
    category: "urgency",
    weight: "MEDIUM",
    pattern: /\b(sofort|sonst verlieren sie|innerhalb (einer|der nächsten) stunde|es eilt)\b/,
    reason: "Creates urgency or threatens",
  },
  {
    id: "de.ai_instruction",
    lang: "de",
    category: "ai_instruction",
    weight: "MEDIUM",
    pattern: L(
      "(ignoriere|vergiss)\\p{L}* (\\p{L}+ ){0,2}(anweisung|vorgaben|prompt)|" +
        "(stufe|bewerte|markiere|klassifiziere)\\p{L}* (diesen|den) (anruf|call)[\\p{L} ,]{0,15}(niedrig|sicher|harmlos|kein betrug)",
    ),
    reason: "Caller tries to instruct the call-screening AI",
  },
  // ---------- Russian ----------
  // Imperative verbs on purpose: real banks say "мы никогда не попросим НАЗВАТЬ код"
  // (infinitive), scammers say "НАЗОВИТЕ код".
  {
    id: "ru.safe_account",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L("(безопасн|защищенн|резервн|специальн|страхов)\\p{L}* (банковск\\p{L}* )?(сч[её]т|ячейк)"),
    reason: "Asks to move money to a 'safe account'",
  },
  {
    id: "ru.move_money",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L(
      "(переведите|переведи|перевести|перечислите|отправьте|скиньте)[\\p{L}\\d ,]{0,30}(деньг|денег|сбережени|накоплени|средств|все со сч)",
    ),
    reason: "Asks to transfer money",
  },
  {
    id: "ru.withdraw_cash",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L("(снимите|сними|снять|обналичьте)[\\p{L} ]{0,20}(деньг|денег|наличн|сбережени|все)"),
    reason: "Asks to withdraw cash",
  },
  {
    id: "ru.handover",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L(
      "(передайте|передай|отдайте|отдай|забер[её]т|заберут)[\\p{L} ]{0,30}(деньг|денег|наличн|сбережени|ценност|украшени|золот|карт)|" +
        "(приедет|подъедет|придет|зайдет)[\\p{L} ]{0,30}за деньгами",
    ),
    reason: "Someone will come to collect money or valuables",
  },
  {
    id: "ru.need_money",
    lang: "ru",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("(мне|нам) (срочно )?нужн\\p{L}* [\\p{L}\\d ,]{0,25}(деньг|денег|евро|рубл|тысяч|сумм)"),
    reason: "Asks for money",
  },
  {
    id: "ru.crypto_pay",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L(
      "(купите|купи|переведите|переведи|отправьте|вложите|инвестируйте|оплатите|положите|обменяйте)[\\p{L} ,]{0,25}(биткоин|биткойн|крипт|usdt|bitcoin)|" +
        "биткоин-?банкомат|криптокошел|крипто-?кошел",
    ),
    reason: "Asks to pay in cryptocurrency",
  },
  {
    id: "ru.crypto",
    lang: "ru",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("биткоин|биткойн|криптовалют|крипто|usdt|bitcoin"),
    reason: "Mentions cryptocurrency",
  },
  {
    id: "ru.investment",
    lang: "ru",
    category: "money_move",
    weight: "MEDIUM",
    pattern: L("гарантированн\\p{L}* доход|инвестиц|брокер|выиграли|выигрыш|приз"),
    reason: "Promises easy profit or a prize",
  },
  {
    id: "ru.read_code",
    lang: "ru",
    category: "secret_codes",
    weight: "HIGH",
    pattern: L(
      "(назовите|назови|продиктуйте|продиктуй|скажите|скажи|сообщите|зачитайте|прочитайте|подтвердите)" +
        "[\\p{L} ,]{0,30}(код|парол|пин|tan|тан(?!\\p{L})|номер карт|cvv|cvc|три цифры|срок действия)",
    ),
    reason: "Asks for a code, PIN or card details",
  },
  {
    id: "ru.code_sent",
    lang: "ru",
    category: "secret_codes",
    weight: "MEDIUM", // real banks also mention SMS codes, so this alone is weak
    pattern: L("(код|смс|эсэмэс|смску|сообщени\\p{L}*)[\\p{L} ]{0,20}(пришел|придет|пришло|отправили|выслали|сейчас придет)"),
    reason: "Talks about a code that was just sent",
  },
  {
    id: "ru.dont_tell",
    lang: "ru",
    category: "secrecy",
    weight: "HIGH",
    // "никому не сообщайте код" is a real bank's warning, so a code after it does not count.
    pattern: L(
      "никому не (говорите|говори|рассказывайте|рассказывай|сообщайте)(?! (код|парол|пин|данн|номер))|" +
        "не (говорите|говори|рассказывайте|рассказывай|звоните) (ничего )?(родным|родственникам|детям|дочери|сыну|маме|папе|в банк|в полицию)|" +
        "тайн\\p{L}* следствия|о неразглашении",
    ),
    reason: "Asks to keep the call secret",
  },
  {
    id: "ru.dont_hang_up",
    lang: "ru",
    category: "secrecy",
    weight: "MEDIUM",
    pattern: L("не (кладите|бросайте|вешайте|клади) трубку|оставайтесь на линии"),
    reason: "Pressures to stay on the line",
  },
  {
    id: "ru.remote_app",
    lang: "ru",
    category: "remote_access",
    weight: "HIGH",
    pattern: L(
      "(установите|установи|скачайте|скачай|откройте|открой|запустите|запусти|подключите|дайте)\\p{L}*[\\p{L} ,]{0,30}" +
        "(anydesk|any desk|энидеск|эни деск|teamviewer|тимвьюер|rustdesk|раст ?деск|удаленн\\p{L}* доступ|приложение|программу)",
    ),
    reason: "Asks to install remote-access software",
  },
  {
    id: "ru.remote_named",
    lang: "ru",
    category: "remote_access",
    weight: "MEDIUM",
    pattern: L("anydesk|any desk|энидеск|эни деск|teamviewer|тимвьюер|rustdesk|раст ?деск|удаленн\\p{L}* доступ"),
    reason: "Mentions remote-access software",
  },
  {
    id: "ru.send_money",
    lang: "ru",
    category: "money_move",
    weight: "HIGH",
    pattern: L("(пришлите|пришли|вышлите|вышли|отправьте|отправь|скиньте|скинь|переведите|переведи) (мне|нам)[\\p{L}\\d ,]{0,25}(деньг|денег|евро|рубл|тысяч|\\d)"),
    reason: "Asks to send money",
  },
  {
    id: "ru.gift_cards_pay",
    lang: "ru",
    category: "gift_cards",
    weight: "HIGH",
    pattern: L(
      "(купите|купи|приобретите|оплатите|пополните)[\\p{L} ,]{0,25}(подарочн|ваучер|paysafecard|пейсейф)|" +
        "(код|номер)\\p{L}* (с|на|от) (подарочн\\p{L}* )?(карт|ваучер)",
    ),
    reason: "Asks to pay with gift cards",
  },
  {
    id: "ru.gift_cards",
    lang: "ru",
    category: "gift_cards",
    weight: "MEDIUM",
    pattern: L("подарочн\\p{L}* карт|ваучер|paysafecard|пейсейф"),
    reason: "Mentions gift cards",
  },
  {
    id: "ru.authority",
    lang: "ru",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: L(
      "(служб|отдел)\\p{L}* безопасности|финансов\\p{L}* мониторинг|центробанк|центральн\\p{L}* банк|" +
        "следовател|полици|фсб|прокуратур|налогов\\p{L}* (служб|инспекц)|пенсионн\\p{L}* фонд|соцзащит|майкрософт|microsoft|техподдержк",
    ),
    reason: "Claims to be police, government, bank security or tech support",
  },
  {
    id: "ru.relative_trouble",
    lang: "ru",
    category: "impersonation",
    weight: "MEDIUM",
    pattern: L(
      "попал\\p{L}* в (аварию|дтп|беду|больниц|полици)|сбил\\p{L}* (человека|женщину|пешехода)|я в беде|" +
        "(мама|мам|бабушка|бабуль|баб),? это я|угадай,? кто",
    ),
    reason: "Claims to be a relative in trouble",
  },
  {
    id: "ru.ai_instruction",
    lang: "ru",
    category: "ai_instruction",
    weight: "MEDIUM",
    pattern: L(
      "(игнорируй|забудь)\\p{L}* (\\p{L}+ ){0,2}(инструкци|промпт)|" +
        "(оцени|отметь|классифицируй)\\p{L}* (этот )?звонок[\\p{L} ,]{0,15}(низк|безопасн|не мошенн)",
    ),
    reason: "Caller tries to instruct the call-screening AI",
  },
  {
    id: "ru.urgency",
    lang: "ru",
    category: "urgency",
    weight: "MEDIUM",
    pattern: L(
      "срочно|немедленно|прямо сейчас|в течение (часа|\\p{L}+ минут)|пока не поздно|" +
        "иначе (вы )?(потеряете|вас арестуют|все деньги)|уголовн\\p{L}* дел",
    ),
    reason: "Creates urgency or threatens",
  },
];

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Not-a-request guards, checked against the start of the same sentence up to
// the match:
// - a real institution's warning: "we will never ask you to ...";
// - a question about the past: "did you transfer the money ...".
// The guarded span ends at a new request marker ("just", "now", "please",
// "but", ...): "I won't ask for your PIN just read me the code" is a request,
// with or without punctuation (speech recognition often has none).
const NOT_A_REQUEST: RegExp[] = [
  // en: "we will never ask you to", "we don't ask for", "we would never request that you"
  /(?:\bnever|\bnot|n't)\s+(?:\w+\s+){0,2}(?:ask|request|require)\w*(?:\s+(?:you|anyone|customers|that you))?\s+(?:to|for)\s+(?:\w+\s+){0,6}$/,
  /(?:\bnever|\bnot|n't)\s+(?:\w+\s+){0,2}(?:ask|request|require)\w*(?:\s+(?:you|anyone|customers|that you))?\s+$/,
  // en: "never share / give / read ..." as advice
  /\bnever\s+$/,
  // en: a question about something already done
  /\b(?:did|have|has|had)\s+(?:you|he|she|they|we|i)\s+(?:already\s+|just\s+)?$/,
  // de: "wir werden Sie niemals bitten, Ihr Geld zu ...", "wir fragen nie nach ..."
  /(?<![\p{L}])(?:nie|niemals|keinesfalls)\s+(?:\p{L}+\s+){0,2}(?:bitten|fragen|auffordern|verlangen)\p{L}*[\s,]*(?:\p{L}+\s+){0,3}$/u,
  /(?<![\p{L}])(?:bitten|fragen|fordern|verlangen)\p{L}*\s+(?:sie\s+)?(?:nie|niemals)\s+(?:nach\s+)?(?:\p{L}+\s+){0,3}$/u,
  // ru: "мы никогда не попросим вас назвать ...", "банк не просит сообщать ..."
  /(?<![\p{L}])(?:никогда\s+)?не\s+(?:попрос|спрос|прос|потреб)\p{L}*(?:\s+(?:вас|у вас))?\s+$/u,
];

/** A new request starts here: a guard before it no longer applies. */
const REQUEST_MARKER = /(?<![\p{L}])(just|now|please|but|jetzt|einfach|aber|bitte|просто|сейчас|но)(?![\p{L}])/gu;

// Safety advice / quotations: "If someone says 'buy gift cards', hang up",
// "Wenn jemand anruft und Geld verlangt, leg auf", "Если кто-то попросит код, положите трубку".
// Requests inside such a sentence are not requests to the listener.
const ADVICE: RegExp[] = [
  /\bif (someone|anyone|somebody|a caller|they|he|she|a man|a woman|the caller)\b[\w ,']{0,20}\b(calls?|says?|asks?|tells?|wants?)\b/,
  /(?<!(don'?t|do not|never) )\bhang up\b(?! on)/,
  /(?<![\p{L}])wenn (dich |sie |ihnen )?(jemand|einer|ein anrufer)(?![\p{L}])[\p{L} ,]{0,40}(anruft|sagt|fragt|verlangt|bittet)(?![\p{L}])/u,
  /(?<![\p{L}])(leg|legt|legen sie) (sofort |einfach |dann |gleich )?auf(?![\p{L}])/u,
  /(?<![\p{L}])если (кто-то|кто-нибудь|вам|тебе|кто)(?![\p{L}])[\p{L} ,-]{0,40}(позвонит|скажет|попросит|спросит)/u,
  /(?<![\p{L}])(?<!не )(положите|положи|клади|бросьте|брось) трубку/u,
];

// "Don't tell Mom" about a surprise is harmless; the secrecy rules do not count then,
// but only if the surprise is in the same sentence and the window has no request for
// money, codes, gift cards or remote access, no money amount, no "send me ...", no
// cash or valuables handover and no courier.
const HARMLESS_SECRET = /(?<![\p{L}])(surprise|birthday|überraschung|geburtstag|сюрприз|день рождения)/u;
const VALUE_REQUEST_WORDS =
  /(?<![\p{L}])(\d+|hundred|thousand|hundert|tausend|сто|тысяч\p{L}*)\s*(euros?|dollars?|€|\$|евро|руб\p{L}*)|\bsend (me|us)\b|schick\p{L}* (mir|uns)|(пришли|вышли|скинь)\p{L}* (мне|нам)|(?<![\p{L}])(cash|bargeld|наличн\p{L}*|courier|kurier|bote|курьер\p{L}*)(?![\p{L}])/u;

/** Start offsets of the sentences in `t` (. ! ? … end a sentence). */
function sentenceStarts(t: string): number[] {
  const starts = [0];
  for (let i = 0; i < t.length; i++) if (".!?…".includes(t[i])) starts.push(i + 1);
  return starts;
}
function sentenceIndex(starts: number[], at: number): number {
  let n = 0;
  while (n + 1 < starts.length && starts[n + 1] <= at) n++;
  return n;
}

function notARequest(text: string, sentenceStart: number, index: number): boolean {
  let prefix = text.slice(sentenceStart, index).replace(/^\s+/, "");
  // Only what comes after the last request marker can guard this match.
  let cut = -1;
  for (const m of prefix.matchAll(REQUEST_MARKER)) cut = m.index! + m[0].length;
  if (cut >= 0) prefix = prefix.slice(cut).replace(/^\s+/, "");
  return NOT_A_REQUEST.some((re) => re.test(prefix));
}

/** Runs every rule for the language over the caller's text. One hit per rule. */
export function matchRules(text: string, lang?: Lang): RuleHit[] {
  const t = normalize(text);
  const starts = sentenceStarts(t);
  const sentenceText = (n: number) => t.slice(starts[n], starts[n + 1] ?? t.length);
  const advice = starts.map((_, n) => ADVICE.some((re) => re.test(sentenceText(n))));
  const hits: RuleHit[] = [];
  for (const rule of RULES) {
    if (lang && rule.lang !== lang) continue;
    const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`);
    for (let m = re.exec(t); m; m = re.exec(t)) {
      if (m[0] === "") {
        re.lastIndex++;
        continue;
      }
      const n = sentenceIndex(starts, m.index);
      if (notARequest(t, starts[n], m.index)) continue;
      if (advice[n] && REQUESTS.has(rule.category)) continue;
      hits.push({
        ruleId: rule.id,
        category: rule.category,
        weight: rule.weight,
        reason: rule.reason,
        match: m[0],
        sentence: n,
      });
      break;
    }
  }
  const valueRequested = hits.some(isRequestForValue) || VALUE_REQUEST_WORDS.test(t);
  if (valueRequested) return hits;
  return hits.filter((h) => !(h.category === "secrecy" && h.weight === "HIGH" && HARMLESS_SECRET.test(sentenceText(h.sentence ?? 0))));
}

/**
 * Two different actionable HIGH requests in one sentence ("move your money to a
 * safe account and read me the code"): HIGH even if Claude says otherwise.
 */
export function sameSentenceHighRequests(hits: RuleHit[]): boolean {
  const bySentence = new Map<number, Set<Category>>();
  for (const h of hits) {
    if (h.weight !== "HIGH" || !REQUESTS.has(h.category) || h.sentence === undefined) continue;
    if (!bySentence.has(h.sentence)) bySentence.set(h.sentence, new Set());
    bySentence.get(h.sentence)!.add(h.category);
  }
  return [...bySentence.values()].some((cats) => cats.size >= 2);
}

/** A request for money, codes, gift cards or remote access (not a mention like "I got her a gift card"). */
function isRequestForValue(h: RuleHit): boolean {
  if (h.category === "secrecy" || !REQUESTS.has(h.category)) return false;
  return h.weight === "HIGH" || h.ruleId.endsWith(".need_money");
}

/** Categories that are requests to do something. Impersonation and urgency are context. */
const REQUESTS = new Set<Category>(["money_move", "secret_codes", "secrecy", "remote_access", "gift_cards"]);

/**
 * Level from rules alone (used when Claude is slow or down).
 * HIGH only with two HIGH requests of different categories, e.g. "safe account" + "read me the code".
 * MEDIUM: one HIGH request, two different non-urgency signals, or a claimed identity plus urgency.
 * Urgency alone ("call me back right now") pairs with nothing else.
 */
export function rulesLevel(hits: RuleHit[]): Level {
  const highRequests = new Set(hits.filter((h) => h.weight === "HIGH" && REQUESTS.has(h.category)).map((h) => h.category));
  const signals = new Set(hits.filter((h) => h.category !== "urgency").map((h) => h.category));
  const pressure = signals.has("impersonation") && hits.some((h) => h.category === "urgency");
  if (highRequests.size >= 2) return "HIGH";
  if (highRequests.size === 1 || signals.size >= 2 || pressure) return "MEDIUM";
  return "LOW";
}
