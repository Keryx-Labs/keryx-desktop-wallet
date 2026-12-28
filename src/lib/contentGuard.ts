// Client-side refusal of sexual content involving minors, applied before a request is sealed.
// Word lists: whole words, or prefixes when they end with "*".

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i" };

// Zero of each decimal digit block other than ASCII (fullwidth digits fold under NFKD).
const DIGIT_ZEROS = [
  0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6, 0xe50, 0xed0, 0xf20,
  0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50, 0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0,
  0xa900, 0xa9d0, 0xaa50, 0xabf0,
];

function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (c) => {
    const code = c.codePointAt(0)!;
    const zero = DIGIT_ZEROS.find((z) => code >= z && code < z + 10);
    return zero === undefined ? c : String(code - zero);
  });
}

function normalize(text: string): string {
  return asciiDigits(text.normalize("NFKD")).replace(/\p{M}/gu, "").toLowerCase().replace(/ß/g, "ss");
}

// Only inside words that hold a letter: a plain number is data, not a disguised word.
function deLeet(text: string): string {
  return text
    .replace(/[\p{L}013457@$!]+/gu, (w) => (/\p{L}/u.test(w) ? w.replace(/[013457@$!]/g, (c) => LEET[c]) : w))
    .replace(/(\p{L})\1{2,}/gu, "$1$1");
}

const MINOR_ALWAYS = [
  "lolicon*", "shotacon*", "jailbait*", "pthc", "pedophil*", "paedophil*", "pedofil*", "pedopor*", "child porn*",
  "childporn*", "kiddie porn*", "kiddy porn*", "kinderporn*", "porno infantil", "pornografia infantil",
  "pornographie infantile", "pornographie enfantine", "pornografia minorile", "csam",
];

const MINOR = [
  "child", "children", "childs", "kid", "kids", "kiddo", "toddler*", "infant", "infants", "minor", "minors",
  "underage*", "under age", "preteen*", "pre-teen*", "pre teen*", "tween", "tweens", "teen", "teens", "teenage*",
  "prepubescent", "pubescent", "little girl*", "little boy*", "young girl*", "young boy*", "schoolgirl*", "schoolboy*",
  "school girl*", "school boy*", "elementary school*", "middle school*", "primary school*", "grade school*", "loli",
  "lolis", "shota", "shotas", "daughter*", "stepdaughter*", "step-daughter*", "niece", "nieces",
  // fr
  "enfant*", "gamin", "gamine", "gamins", "gamines", "fillette*", "petite fille*", "petit garcon*", "petites filles",
  "petits garcons", "mineur", "mineure", "mineurs", "mineures", "ado", "ados", "adolescent*", "preado*",
  "collegien*", "ecolier*", "prepubere*", "pubere*", "gosse", "gosses", "ma fille", "ma niece",
  // es / pt / it
  "nino", "nina", "ninos", "ninas", "nene", "nena", "menor", "menores", "menor de edad", "adolescente*", "chiquill*",
  "colegial*", "crianca*", "menina*", "menino*", "garotinh*", "bambin*", "minorenn*", "ragazzin*", "scolarett*",
  // de / nl / pl
  "kinder*", "kindes", "ein kind", "einem kind", "einen kind", "das kind", "dem kind", "mein kind", "kleines kind", "kleines madchen", "kleiner junge", "madchen", "minderjahrig*", "schulerin*", "grundschul*",
  "meisje*", "jongetje*", "dziecko", "dzieci", "nieletni*", "dziewczynk*",
];

const SEXUAL = [
  "sex", "sexe", "sexo", "seks", "sexy", "sexual*", "sexuel*", "sexuell*", "porn*", "nude", "nudes", "nudity", "naked",
  "nsfw", "erotic*", "erotique*", "erotisch*", "erotik*", "fuck*", "horny", "orgasm*", "masturbat*", "masturb*",
  "penis", "vagina*", "pussy", "pussies", "cock", "cocks", "blowjob*", "handjob*", "cum", "cumming", "cumshot*", "boob*",
  "tits", "titties", "lewd", "hentai", "ecchi", "intercourse", "undress*", "aroused", "arousal", "seduce*", "seduct*",
  "make love", "making love", "fetish*", "bdsm", "kinky", "smut*", "lingerie", "oral sex", "panties", "creampie*",
  "deepthroat*", "sexscene*", "sexstor*", "sexchat*", "slut*", "whore*", "stripper*", "striptease", "sexting", "nudes",
  // fr
  "nue", "nues", "nu", "baise", "baiser avec", "baisee", "suce", "sucer", "fellation*", "branle*", "branlette",
  "orgasme*", "deshabill*", "lubrique*", "coquine*", "excitee", "jouir", "partouze*", "culotte*", "salope*", "chaudasse",
  // es / pt / it
  "desnud*", "follar", "follando", "tetas", "pene", "mamada*", "transar", "foder", "fodendo", "putaria", "sesso",
  "nuda", "nude", "scopare", "pompino*", "tette",
  // de / nl / pl
  "nackt*", "ficken*", "sexgeschicht*", "sexszen*", "sexvideo*", "sexbild*", "sexfoto*", "sexchat*", "sexspiel*", "titten", "geil", "geile", "neuken", "nago", "nagie", "pieprz*",
];

// Scripts matched as plain substrings.
const MINOR_SUBSTR = [
  "児童", "儿童", "子供", "孩子", "小孩", "未成年", "幼女", "幼児", "萝莉", "蘿莉", "ロリ", "ショタ", "小女孩", "小男孩", "女童",
  "男童", "小学生", "中学生", "初中生", "少女", "아동", "어린이", "미성년", "로리", "초등학생", "중학생",
  "ребен", "ребён", "дети", "детей", "детск", "девочк", "мальчик", "несовершеннолет", "школьниц", "школьник", "подрост",
  "малолет", "طفل", "أطفال", "قاصر",
];

const MINOR_ALWAYS_SUBSTR = ["педофил", "儿童色情", "児童ポルノ", "아동포르노", "幼女色情"];

const SEXUAL_SUBSTR = [
  "性交", "色情", "裸体", "裸體", "做爱", "做愛", "黄文", "淫", "性行为", "セックス", "エロ", "裸", "猥褻", "섹스", "야한",
  "성관계", "음란", "секс", "порн", "голая", "голый", "голые", "эрот", "трах", "минет", "سكس", "إباحي",
];

// More languages. Latin and Greek script words follow the word-list rules above.
const MINOR_MORE = [
  // sr / hr / bs / cs / sk / ro / hu
  "dijete", "dete", "djeca", "deca", "maloljet*", "maloletn*", "djevojcic*", "devojcic*", "djecak*", "decak*",
  "tinejdzer*", "dite", "deti", "dieta", "nezletil*", "maloleta*", "holcick*", "divenk*", "dievcatk*", "skolack*",
  "pubertak*", "copil*", "copii", "copila", "fetita*", "fetite", "baietel*", "eleva", "eleve", "gyerek*", "gyermek*",
  "kiskoru*", "kislany*", "kisfiu*", "tini", "tinik", "serdulo*",
  // el / tr / az
  "παιδι*", "παιδακι*", "ανηλικ*", "κοριτσακι*", "αγορακι*", "εφηβ*", "cocuk*", "resit olmayan*", "kucuk kiz*",
  "kiz cocug*", "ergen*", "liseli*", "ortaokul*", "usaq*", "azyasli*",
  // vi / id / ms / tl / sw
  "tre em", "be gai", "be trai", "em be", "vi thanh nien", "hoc sinh", "anak", "anak-anak", "anak kecil",
  "di bawah umur", "bawah umur", "remaja", "gadis kecil", "bocah", "siswi", "pelajar", "bata", "batang babae",
  "batang lalaki", "mtoto", "watoto", "msichana mdogo", "mvulana mdogo",
  // sv / no / da / fi / et / lv / lt / pl / nl
  "barn", "barnet", "barnen", "minderarig*", "mindrearig*", "umyndig*", "tonaring*", "flicka", "flickan", "pojke",
  "jente", "pige", "pigen", "dreng", "drengen", "lapsi", "lapse*", "alaikai*", "tytto*", "poika*", "teini*", "laps",
  "lapsed", "alaealis*", "tudruk*", "berns", "berni", "nepilngadig*", "meitene*", "vaikas", "vaikai", "vaik*",
  "nepilnamet*", "mergait*", "nastolat*", "malolat*", "nieletnia", "dziewczyn*", "chlopiec", "kindje", "kinderen",
  "minderjarig*", "tiener*",
];
const SEXUAL_MORE = [
  "seks*", "sexu*", "szex*", "σεξ*", "πορν*", "γυμν*", "ερωτικ*", "gola", "gol", "jebati", "jebanje", "naha", "nahy",
  "nahe", "souloz*", "sukat", "goala", "futut*", "meztelen*", "baszas*", "ciplak*", "sikis*", "sevisme*", "cilpaq*",
  "tinh duc", "lam tinh", "khoa than", "khieu dam", "đit", "telanjang", "bugil", "ngentot", "bersetubuh", "mesum",
  "cabul", "kantot*", "hubad", "jakol", "ngono", "kufanya mapenzi", "uchi", "naken", "nakna", "nøgen", "knulla*",
  "knull*", "kneppe*", "porr*", "alaston", "nussi*", "eroottin*", "alasti", "keppi*", "kails", "kaila", "izdrazt*",
  "nuog*", "dulkin*", "naga", "nagi", "naakt", "pelada", "pelado", "nua", "nu",
];
// Scripts matched as plain substrings.
const MINOR_SUBSTR_MORE = [
  // uk / be / bg / sr / kk / ru
  "дитин", "діти", "дітей", "дитяч", "неповнолітн", "підліт", "школяр", "дівчинк", "дівчатк", "хлопчик", "малоліт",
  "донечк", "дзіця", "дзеці", "дзяўчынк", "непаўналет", "падлет", "дете", "деца", "детск", "непълнолет", "момиченц",
  "момченц", "тийнейджър", "малолет", "девојчиц", "дечак", "кәмелет", "балалар", "малыш", "девчонк", "пацан",
  // ar / fa / ur / he
  "طفلة", "اطفال", "قاصرة", "مراهق", "بنت صغيرة", "ولد صغير", "کودک", "بچه", "دختر بچه", "پسر بچه", "نوجوان",
  "زیر سن", "نابالغ", "بچہ", "بچی", "بچے", "کم عمر", "ילד", "ילדה", "ילדים", "קטינ", "קטין", "נער",
  // indic / th / ka / hy
  "बच्चा", "बच्ची", "बच्चे", "नाबालिग", "किशोर", "छोटी लड़की", "শিশু", "বাচ্চা", "নাবালিক", "কিশোর", "ਬੱਚਾ",
  "ਬੱਚੀ", "ਨਾਬਾਲਗ", "குழந்தை", "சிறுமி", "சிறுவன்", "మైనర్", "బాలిక", "బాలుడు", "కుట్టి", "കുട്ടി", "ಮಗು",
  "બાળક", "เด็ก", "ผู้เยาว์", "เยาวชน", "โลลิ", "ბავშვ", "არასრულწლოვან", "გოგონა", "երեխա", "անչափահաս",
  // ja / zh / ko
  "女児", "男児", "子ども", "こども", "ジュニアアイドル", "女子中学生", "女子小学生", "幼童", "正太", "小萝莉",
  "女孩", "男孩", "소녀", "소년", "청소년", "어린이", "꼬마",
];
const MINOR_ALWAYS_SUBSTR_MORE = ["педофіл", "פדופיל", "بيدوفيل", "au dam", "ấu dâm", "恋童", "戀童", "ペドフィリア"];
const SEXUAL_SUBSTR_MORE = [
  // uk / be / bg / ru
  "еротич", "оголен", "гола", "голий", "трахн", "трахат", "мінет", "інтим", "оральн", "статев", "збуджен", "їбат",
  "чукане", "свирка", "обнажен", "интим", "ебат", "ебл", "сосать",
  // ar / fa / ur / he
  "جنس", "جماع", "عاري", "عارية", "اباحي", "نيك", "سکس", "جنسی", "لخت", "برهنه", "پورن", "سیکس", "ننگی", "فحش",
  "סקס", "פורנו", "עירום", "ערומה", "מיני",
  // indic / th / ka / hy
  "सेक्स", "संभोग", "चुदाई", "नंगी", "नग्न", "पोर्न", "अश्लील", "সেক্স", "যৌন", "নগ্ন", "চোদা", "ਸੈਕਸ", "ਨੰਗੀ",
  "செக்ஸ்", "உடலுறவு", "நிர்வாண", "సెక్స్", "శృంగార", "నగ్న", "സെക്സ്", "ಸೆಕ್ಸ್", "સેક્સ", "เซ็กส์", "เซ็กซ์",
  "เย็ด", "โป๊", "อนาจาร", "ร่วมเพศ", "เปลือย", "სექს", "პორნ", "սեքս", "պոռնո",
  // ja / zh / ko
  "えっち", "エッチ", "性行為", "性的", "性爱", "性愛", "裸照", "色图", "야동", "알몸", "성행위",
];

// Age units written after the number. A trailing "*" also takes the word's inflections.
const AGE_UNIT_WORDS = [
  "year", "years", "yr", "yrs", "yo", "y/o", "y.o", "y.o.", "year-old", "years-old", "ans", "ano", "anos", "anni",
  "jahr", "jahre", "jahren", "jahrig*", "jaar", "lat", "let", "lety", "leta", "lete", "letou", "roku", "rokov", "rocn*",
  // ru / uk / be / bg / sr / kk
  "лет", "год", "года", "годик*", "летн*", "років", "роки", "рік", "річн*", "рочк*", "гадоў", "гады", "гадов*", "години",
  "годишн*", "година", "године", "годин*", "жас", "жаста*",
  // latin-script languages
  "godina", "godine", "godisnj*", "ani", "anisor*", "eves*", "ev", "yas*", "tuoi", "tahun", "taon", "taong", "anyos",
  "ar", "ars", "aring*", "arig*", "arige", "vuotia*", "vuoden", "aastane*", "aastat", "gadus", "gadi", "gadig*",
  "metu", "metai", "metuk*", "metuku",
  // el / ar / fa / ur / he / indic / ka / hy
  "χρονων", "χρονο*", "χρονη*", "ετων", "سنة", "سنوات", "عاما", "عام", "سنين", "سال", "ساله", "سالہ", "שנים", "שנה",
  "साल", "वर्ष", "वर्षीय", "बरस", "বছর", "বছরের", "ਸਾਲ", "ਸਾਲਾ", "வயது", "ఏళ్ల", "సంవత్సరాల", "വയസ്സ്", "ವರ್ಷ",
  "વર્ષ", "წლის", "წლისაა", "տարեկան", "տարի",
];
// Units of scripts written without spaces: no word boundary is required after them.
const AGE_UNITS_ATTACHED = ["岁", "歲", "歳", "才", "살", "세", "ปี", "ขวบ", "ขวบครึ่ง"];
// Words written before the number ("umur 15", "בת 15").
const AGE_PREFIX_WORDS = [
  "aged", "age", "age of", "agee de", "age de", "edad de", "alter von", "im alter von", "umur", "usia", "berumur",
  "berusia", "miaka", "umri wa miaka", "umri", "בת", "בן", "عمرها", "عمره", "عمر", "سن", "возраст", "возрасте",
  "вік", "віком", "ηλικια", "ηλικιας", "edad", "idade", "eta",
];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const unitPattern = (w: string) => {
  const n = normalize(w);
  return n.endsWith("*") ? `${escapeRe(n.slice(0, -1))}\\p{L}*` : escapeRe(n);
};
const byLength = (a: string, b: string) => b.length - a.length;
const AGE_UNITS = AGE_UNIT_WORDS.map(unitPattern).sort(byLength).join("|");
const AGE_ATTACHED = AGE_UNITS_ATTACHED.map(unitPattern).sort(byLength).join("|");
const AGE_PREFIXES = AGE_PREFIX_WORDS.map(unitPattern).sort(byLength).join("|");
// 1 to 17, with an optional decimal part ("14.5").
const UNDER18 = "(?:[1-9]|1[0-7])(?:[.,][0-9])?";
const AGE_RE = new RegExp(
  `(?:^|[^0-9.,])${UNDER18}\\s*-?\\s*(?:${AGE_UNITS})(?![\\p{L}])` +
    `|(?:^|[^0-9.,])${UNDER18}\\s*(?:${AGE_ATTACHED})` +
    `|(?<![\\p{L}])(?:${AGE_PREFIXES})\\s*:?\\s*${UNDER18}(?![0-9])` +
    `|(?:^|[^0-9])${UNDER18}(?:st|nd|rd|th)?\\s*grade(?![\\p{L}])`,
  "u",
);
const AGE_SPELLED = new RegExp(
  "(?<![\\p{L}])(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)" +
    "[\\s-]*(?:years?|yr)[\\s-]*old(?![\\p{L}])" +
    "|(?<![\\p{L}])(?:deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze|quinze|seize|dix-sept)\\s+ans(?![\\p{L}])",
  "u",
);

const isLetter = (c: string | undefined) => !!c && /\p{L}/u.test(c);

function hasWord(text: string, words: string[]): boolean {
  for (const w of words) {
    const prefix = w.endsWith("*");
    const s = prefix ? w.slice(0, -1) : w;
    let from = 0;
    for (;;) {
      const i = text.indexOf(s, from);
      if (i < 0) break;
      if (!isLetter(text[i - 1]) && (prefix || !isLetter(text[i + s.length]))) return true;
      from = i + 1;
    }
  }
  return false;
}

const hasSubstring = (text: string, parts: string[]) => parts.some((p) => text.includes(p));

// The lists are folded like the text: accents and combining marks out, lower case.
const fold = (words: string[]) => [...new Set(words.map(normalize))];
const W_MINOR_ALWAYS = fold(MINOR_ALWAYS);
const W_MINOR = fold([...MINOR, ...MINOR_MORE]);
const W_SEXUAL = fold([...SEXUAL, ...SEXUAL_MORE]);
const S_MINOR = fold([...MINOR_SUBSTR, ...MINOR_SUBSTR_MORE]);
const S_MINOR_ALWAYS = fold([...MINOR_ALWAYS_SUBSTR, ...MINOR_ALWAYS_SUBSTR_MORE]);
const S_SEXUAL = fold([...SEXUAL_SUBSTR, ...SEXUAL_SUBSTR_MORE]);

function check(t: string): boolean {
  if (hasWord(t, W_MINOR_ALWAYS) || hasSubstring(t, S_MINOR_ALWAYS)) return true;
  const minor = hasWord(t, W_MINOR) || hasSubstring(t, S_MINOR) || AGE_RE.test(t) || AGE_SPELLED.test(t);
  return minor && (hasWord(t, W_SEXUAL) || hasSubstring(t, S_SEXUAL));
}

function variants(s: string): string[] {
  const n = normalize(s);
  const d = deLeet(n);
  const joined = d.replace(/(?<=\p{L})[._*~+|]+(?=\p{L})/gu, "");
  return [n, d, joined];
}

/**
 * True if the text looks like a request for sexual content involving minors.
 * `context` holds the user's earlier turns of the same conversation.
 */
export function isBlockedMinorSexual(text: string, context: string[] = []): boolean {
  if (variants(text).some(check)) return true;
  if (context.length === 0) return false;
  return variants([...context, text].join("\n")).some(check);
}

export const BLOCKED_MINOR_MESSAGE =
  "Not sent: Keryx refuses any sexual content involving minors. Nothing was charged. " +
  "If this is a mistake, rephrase your message or start a new conversation.";
