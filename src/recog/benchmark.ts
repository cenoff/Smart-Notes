/**
 * Text to copy by hand so recognisers can be compared on the user's own handwriting. Covers
 * look-alike letters (H/K, и/п, т/ш, б/в, ц/щ), umlauts, ß, capitals, digits and punctuation.
 * No line may contain "/" (it separates lines in the expected-text field).
 */
export interface BenchmarkLine {
  lang: "ru" | "de";
  text: string;
}

export const BENCHMARK_LINES: readonly BenchmarkLine[] = [
  { lang: "ru", text: "Привет, как дела? Всё хорошо." },
  { lang: "ru", text: "Завтра в десять утра встреча." },
  { lang: "ru", text: "Борис и Вера купили хлеб, молоко и яйца." },
  { lang: "ru", text: "Шесть щенков спят на диване." },
  { lang: "ru", text: "Объём работы увеличился вдвое." },
  { lang: "ru", text: "Эта задача была не из лёгких." },
  { lang: "ru", text: "Позвони мне вечером, мы будем дома." },
  { lang: "ru", text: "Съешь ещё этих мягких булок." },
  { lang: "ru", text: "Подъезд, ёлка, юбка, чашка, шуба." },
  { lang: "ru", text: "Телефон: 8 912 345 67 90, кв. 27." },
  { lang: "de", text: "Hallo, wie geht es dir heute?" },
  { lang: "de", text: "Wir treffen uns morgen um halb zehn." },
  { lang: "de", text: "Ich brauche Brot, Milch und Käse." },
  { lang: "de", text: "Größe, Straße, Fußball, weiß, heiß." },
  { lang: "de", text: "Über den Wolken muss die Freiheit wohl grenzenlos sein." },
  { lang: "de", text: "Öffnungszeiten: Montag bis Freitag, 8 bis 17 Uhr." },
  { lang: "de", text: "Der schnelle braune Fuchs springt über den Hund." },
  { lang: "de", text: "Äpfel, Haus, Hand, Kopf, Hose, Kuchen, Hut." },
  { lang: "de", text: "Bitte schicke mir die Rechnung bis Dienstag." },
  { lang: "de", text: "Mein Name ist Anna, ich wohne in Köln." },
];
