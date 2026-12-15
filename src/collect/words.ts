/**
 * What to write for the training set: the letters and sequences that cursive turns into something
 * else than print, the words used most in notes, capitals, digits, German, and basic punctuation.
 * Every text is unique across groups. `repeats` is how many rounds the group takes part in.
 */
export interface WordGroup {
  id: string;
  label: string;
  repeats: number;
  items: string[];
}

export const WORD_GROUPS: WordGroup[] = [
  {
    id: "minims",
    label: "Похожие палочки",
    repeats: 3,
    items: ["минимум", "тишина", "шиповник", "мышиный", "лилии", "пилим", "пишите", "мимо", "нитка", "платье", "шалаш", "мышь"],
  },
  {
    id: "loops",
    label: "Петли и хвосты",
    repeats: 3,
    items: [
      "дедушка", "гуси", "дочь", "чашка", "чудеса", "зима", "язык", "фонарь", "жёлудь", "щука", "щётка",
      "цветок", "этаж", "юбка", "объявление", "подъезд", "ёжик", "шёлк", "лёгкий", "объём", "друзья", "жизнь",
    ],
  },
  {
    id: "common",
    label: "Частые слова",
    repeats: 3,
    items: [
      "что", "это", "как", "или", "если", "когда", "потому", "который", "только", "очень", "можно", "нужно",
      "есть", "было", "будет", "уже", "ещё", "тоже", "чтобы", "между", "после", "через", "всегда", "сегодня",
      "завтра", "вчера", "привет", "пожалуйста", "спасибо", "хорошо",
    ],
  },
  {
    id: "capitals",
    label: "Заглавные",
    repeats: 3,
    items: [
      "Александр", "Борис", "Вера", "Галина", "Дмитрий", "Елена", "Жанна", "Зоя", "Игорь", "Катя", "Лев", "Мария",
      "Наташа", "Олег", "Павел", "Роман", "Сергей", "Татьяна", "Ульяна", "Фёдор", "Христина", "Цветаева", "Чехов",
      "Шура", "Щербаков", "Эльвира", "Юлия", "Яна", "Москва",
    ],
  },
  {
    id: "digits",
    label: "Цифры",
    repeats: 3,
    items: ["0123456789", "9876543210", "12.05.2026", "15:30", "3,14", "25 %", "№ 7", "5 кг", "+7 (900) 123-45-67", "2 + 3 = 5"],
  },
  {
    id: "german",
    label: "Немецкий",
    repeats: 3,
    items: [
      "Straße", "Mädchen", "schön", "über", "Brötchen", "Käse", "müde", "Fußball", "Bücher", "Gemüse", "Äpfel", "Öl",
      "Übung", "Grüße", "heißen", "weiß", "groß", "Freundschaft", "Entschuldigung", "Zeitung", "Wochenende",
      "Geschäft", "Hausaufgaben", "Frühstück", "Mittagessen", "Arbeit", "Bahnhof", "Danke", "Bitte", "Guten Morgen",
      "Tschüss", "Hallo", "Zürich", "Quelle", "Vogel", "Jacke",
    ],
  },
  {
    id: "punctuation",
    label: "Знаки препинания",
    repeats: 2,
    items: [
      "Да, нет.", "Что? Да!", "Стоп!", "Почему?", "Ну, да.", "а, б, в", "Итого: 5", "хлеб; сыр", "кто-то", "по-моему",
      "— да", "«да»", "(пять)", "т. е.", "и т. д.", "...", "а/б", "что-нибудь", "Wie geht's?", "„Hallo“", "Ja, bitte.", "z. B.",
    ],
  },
];
