"""Rendering, line synthesis, decoding and error rates for fine-tuning the handwriting recogniser.
The renderer is a port of src/recog/render.ts so training images look like the ones the plugin feeds the model."""
import hashlib, json, math, random
import numpy as np
import yaml
from PIL import Image, ImageDraw

H = 48            # model input height
MARGIN = 0.05     # padding around the line, as a fraction of its height (render.ts MARGIN)
PENS = (1.6, 2.4, 3.2)  # pen widths the plugin renders (render.ts PEN_VARIANTS)


# ───────────── dictionary ─────────────
class Alphabet:
    """Class 0 is the CTC blank, 1..N the dictionary, N+1 the space."""

    def __init__(self, yml_path):
        y = yaml.safe_load(open(yml_path, encoding="utf8"))
        self.chars = y["PostProcess"]["character_dict"] if "PostProcess" in y else y["character_dict"]
        self.index = {c: i + 1 for i, c in enumerate(self.chars)}
        self.space = len(self.chars) + 1
        self.size = len(self.chars) + 2

    def missing(self, text):
        return sorted({c for c in text if c != " " and c not in self.index})

    def encode(self, text):
        return [self.space if c == " " else self.index[c] for c in text]

    def decode(self, probs):
        """Greedy CTC decode of one [T, C] array; returns (text, mean confidence of emitted characters)."""
        ids = probs.argmax(1)
        best = probs.max(1)
        out, conf, prev = [], [], 0
        for i, p in zip(ids, best):
            if i != prev and i != 0:
                out.append(" " if i == self.space else self.chars[i - 1])
                conf.append(float(p))
            prev = i
        return "".join(out), (sum(conf) / len(conf) if conf else 0.0)


def lev(a, b):
    d = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        n = [i]
        for j, cb in enumerate(b, 1):
            n.append(min(d[j] + 1, n[-1] + 1, d[j - 1] + (ca != cb)))
        d = n
    return d[-1]


def norm(t):
    return " ".join(t.lower().split())


def cer_counts(ref, hyp):
    ref, hyp = norm(ref), norm(hyp)
    return lev(ref, hyp), max(1, len(ref))


# ───────────── rendering ─────────────
def render(strokes, pen, margin=MARGIN, ss=4):
    """strokes: list of lists of (x, y). Returns (gray float32 [48, w] in 0..1 with 1 = white, w)."""
    xs = [p[0] for s in strokes for p in s]
    ys = [p[1] for s in strokes for p in s]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    h = max(maxy - miny, 12)
    pad = h * margin
    boxw, boxh = maxx - minx + 2 * pad, h + 2 * pad
    sy = H / boxh
    w = max(8, min(math.ceil(boxw * sy), 2133))
    sx = w / boxw
    im = Image.new("L", (w * ss, H * ss), 255)
    d = ImageDraw.Draw(im)
    f = lambda p: ((p[0] - minx + pad) * sx * ss, (p[1] - miny + pad) * sy * ss)
    for s in strokes:
        q = [f(p) for p in s]
        if len(q) == 1:
            q = [q[0], (q[0][0] + 0.4, q[0][1])]
        d.line(q, fill=0, width=max(1, round(pen * ss)), joint="curve")
        r = pen * ss / 2
        for x, y in (q[0], q[-1]):
            d.ellipse([x - r, y - r, x + r, y + r], fill=0)
    im = im.resize((w, H), Image.BOX)
    return np.asarray(im, dtype=np.float32) / 255, w


def to_input(gray, w):
    """The plugin's tensor: normalised, copied to all three channels, zero-padded to max(640, 1.5 w)."""
    tw = min(3200, max(640, math.ceil(w * 1.5)))
    x = np.zeros((3, H, tw), dtype=np.float32)
    x[:, :, :w] = ((gray - 0.5) / 0.5)[None]
    return x


def deskew(strokes):
    """Projection-profile tilt search, as baselineSlope in ctc.ts; returns the levelled strokes."""
    pts = np.array([p for s in strokes for p in s])
    best, bs = -1, 0.0
    for k in range(-30, 31):
        s = k / 100
        y = pts[:, 1] - s * pts[:, 0]
        hist, _ = np.histogram(y, bins=np.arange(y.min(), y.max() + 4, 4))
        sc = (hist.astype(float) ** 2).sum() - abs(s) * 0.01 * len(pts)
        if sc > best:
            best, bs = sc, s
    a = -math.atan(bs)
    ca, sa = math.cos(a), math.sin(a)
    cx, cy = pts[:, 0].mean(), pts[:, 1].mean()
    return [[((x - cx) * ca - (y - cy) * sa, (x - cx) * sa + (y - cy) * ca) for x, y in s] for s in strokes]


def batch_inputs(items):
    """items: list of [3, 48, tw] arrays -> one zero-padded batch."""
    tw = max(i.shape[2] for i in items)
    tw = -(-tw // 128) * 128  # few distinct widths: the GPU allocator fragments badly with many shapes
    out = np.zeros((len(items), 3, H, tw), dtype=np.float32)
    for k, i in enumerate(items):
        out[k, :, :, : i.shape[2]] = i
    return out


# ───────────── data ─────────────
def load_words(path, alphabet):
    """Returns (samples, skipped). A sample is {'text', 'strokes': [[(x, y)...]...], 'h': height of the writing}."""
    data = json.load(open(path, encoding="utf8"))["samples"]
    samples, skipped = [], []
    for s in data:
        miss = alphabet.missing(s["text"])
        if miss:
            skipped.append((s["text"], "".join(miss)))
            continue
        strokes = [[(x[i], x[i + 1]) for i in range(0, len(x), 4)] for x in s["strokes"] if len(x) >= 4]
        if not strokes:
            continue
        ys = sorted(p[1] for st in strokes for p in st)
        mid = ys[len(ys) // 2]
        strokes = [[(x, y - mid) for x, y in st] for st in strokes]  # writing's own centre on y = 0
        hh = max(ys[int(0.95 * (len(ys) - 1))] - ys[int(0.05 * (len(ys) - 1))], 8.0)
        samples.append({"text": s["text"], "strokes": strokes, "h": hh})
    return samples, skipped


def is_held(text, frac):
    """Stable by text (not by position), so the held-out words stay the same when more samples are added."""
    return int(hashlib.md5(text.encode("utf8")).hexdigest(), 16) % 1000 < frac * 1000


def split_samples(samples, frac):
    """-> (train, unseen, familiar).
    unseen:   whole texts held out, never trained on  -> "незнакомый текст"
    familiar: for texts written more than once, the latest sample is held out while the earlier ones train
              -> "знакомый текст" (known words, but a handwriting sample the model has not seen)"""
    unseen = [s for s in samples if is_held(s["text"], frac)]
    by = {}
    for s in samples:
        if not is_held(s["text"], frac):
            by.setdefault(s["text"], []).append(s)
    train, familiar = [], []
    for group in by.values():
        if len(group) >= 2:
            familiar.append(group[-1])
            train += group[:-1]
        else:
            train += group
    return train, unseen, familiar


def augment_word(rng, strokes, href):
    """Stroke-level distortions of one written word: smooth warp, per-stroke jitter, x-stretch, fewer points."""
    a1, a2 = rng.uniform(0, 0.05) * href, rng.uniform(0, 0.05) * href
    l1, l2 = rng.uniform(1.0, 2.5) * href, rng.uniform(1.0, 2.5) * href
    p1, p2 = rng.uniform(0, 2 * math.pi), rng.uniform(0, 2 * math.pi)
    xs = rng.uniform(0.85, 1.2)
    drop = rng.uniform(0, 0.3)
    out = []
    for st in strokes:
        ox, oy = rng.gauss(0, 0.03 * href), rng.gauss(0, 0.03 * href)
        sc, rot = rng.uniform(0.95, 1.05), rng.gauss(0, 0.03)
        c, s = math.cos(rot), math.sin(rot)
        pts = []
        for x, y in st:
            x2, y2 = (x * c - y * s) * sc + ox, (x * s + y * c) * sc + oy
            x2 += a1 * math.sin(2 * math.pi * y2 / l1 + p1)
            y2 += a2 * math.sin(2 * math.pi * x2 / l2 + p2)
            pts.append((x2 * xs, y2))
        if len(pts) > 6 and drop > 0:
            pts = [pts[0]] + [p for p in pts[1:-1] if rng.random() > drop] + [pts[-1]]
        out.append(pts)
    return out


def compose_line(rng, pool, max_words=7, max_units=1500.0, augment=False):
    """Glue 2-7 written words into one line: random gaps (some words run together), sizes, slant, tilt."""
    href = float(np.median([s["h"] for s in pool]))
    n = rng.randint(2, max_words)
    cursor, strokes, texts = 0.0, [], []
    shear_line = rng.gauss(0, 0.06)
    for _ in range(n):
        s = rng.choice(pool)
        sc = rng.uniform(0.85, 1.15)
        k = shear_line + rng.gauss(0, 0.04)
        dy = rng.gauss(0, 0.08 * href)
        src = augment_word(rng, s["strokes"], href) if augment else s["strokes"]
        minx = min(p[0] for st in src for p in st)
        pts = [[((x - minx) * sc + k * y * sc + cursor, y * sc + dy) for x, y in st] for st in src]
        right = max(p[0] for st in pts for p in st)
        if strokes and right > max_units:
            break
        strokes += pts
        texts.append(s["text"])
        r = rng.random()
        gap = rng.uniform(-0.15, 0.05) if r < 0.25 else rng.uniform(0.05, 0.35) if r < 0.8 else rng.uniform(0.35, 0.7)
        cursor = right + gap * href
    if len(texts) < 2:
        return compose_line(rng, pool, max_words, max_units, augment)
    a = rng.gauss(0, 0.02)
    ca, sa = math.cos(a), math.sin(a)
    strokes = [[(x * ca - y * sa, x * sa + y * ca) for x, y in st] for st in strokes]
    return strokes, " ".join(texts)


def read_real_lines(path):
    """TSV: truth <TAB> strokes ('x,y x,y | x,y ...')."""
    out = []
    for row in open(path, encoding="utf8"):
        row = row.rstrip("\n")
        if not row:
            continue
        truth, ink = row.split("\t")
        strokes = [[tuple(map(float, p.split(","))) for p in s.split()] for s in ink.split(" | ")]
        out.append((truth, strokes))
    return out


# ───────────── training data loader pieces (module level, so spawned workers can import them) ─────────────
import torch


class Lines(torch.utils.data.Dataset):
    def __init__(self, pool, n, seed, alphabet, fixed_pen=None, augment=False):
        self.pool, self.n, self.seed, self.alphabet, self.fixed_pen, self.augment = pool, n, seed, alphabet, fixed_pen, augment

    def __len__(self):
        return self.n

    def __getitem__(self, i):
        rng = random.Random(self.seed * 1000003 + i)
        strokes, text = compose_line(rng, self.pool, augment=self.augment)
        pen = self.fixed_pen or rng.uniform(1.4, 3.6)
        gray, w = render(strokes, pen)
        return to_input(gray, w), self.alphabet.encode(text), text


def collate(items):
    x = torch.from_numpy(batch_inputs([i[0] for i in items]))
    tgt = torch.tensor([c for i in items for c in i[1]], dtype=torch.long)
    tl = torch.tensor([len(i[1]) for i in items], dtype=torch.long)
    return x, tgt, tl, [i[2] for i in items]
