"""Fine-tune the Cyrillic PP-OCR recogniser on the user's own handwriting and write a new ONNX.

    python run.py                 # full run (GPU if there is one)
    python run.py --steps 40      # quick check that everything works

Words written in "Сбор слов" are glued into thousands of synthetic lines; the model is trained on those,
tested on held-out words and on real lines, and the best weights are put back into the original ONNX graph.
"""
import argparse, copy, math, os, random, sys, time
for _s in (sys.stdout, sys.stderr):  # Windows consoles default to a legacy code page
    _s.reconfigure(encoding="utf-8", errors="replace")
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import torch
import onnxruntime as ort
from lib import (PENS, Alphabet, Lines, collate, batch_inputs, cer_counts, compose_line, deskew, load_words, read_real_lines,
                 render, split_samples, to_input)
from convert import load_torch, save_onnx

ap = argparse.ArgumentParser()
ap.add_argument("--words", default=os.path.join(HERE, "data", "words-dataset.json"))
ap.add_argument("--real", default=os.path.join(HERE, "data", "real_lines.tsv"))
ap.add_argument("--model", default=os.path.join(HERE, "models", "cyr-medium.onnx"))
ap.add_argument("--yml", default=os.path.join(HERE, "models", "cyr-medium.yml"))
ap.add_argument("--out", default=os.path.join(HERE, "out"))
ap.add_argument("--steps", type=int, default=3000)
ap.add_argument("--batch", type=int, default=16)
ap.add_argument("--lr", type=float, default=1e-4)
ap.add_argument("--backbone-lr-mult", type=float, default=0.25)
ap.add_argument("--eval-every", type=int, default=250)
ap.add_argument("--val-frac", type=float, default=0.12)
ap.add_argument("--val-lines", type=int, default=120)
ap.add_argument("--workers", type=int, default=-1)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--all-data", action="store_true", help="train on every sample (the tests then see training words) and export the final weights: for the model you will actually use")
ap.add_argument("--no-augment", action="store_true", help="turn off stroke-level augmentation")
def main():
    global args
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    logf = open(os.path.join(args.out, "log.txt"), "a", encoding="utf8")


    def log(*a):
        s = " ".join(str(x) for x in a)
        print(s, flush=True)
        logf.write(s + "\n")
        logf.flush()


    dev = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    if dev == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.backends.cudnn.benchmark = False
    log(f"== run {time.strftime('%Y-%m-%d %H:%M:%S')} device={dev} torch={torch.__version__} steps={args.steps} batch={args.batch}")
    random.seed(args.seed); np.random.seed(args.seed); torch.manual_seed(args.seed)

    # ───────────── data ─────────────
    alpha = Alphabet(args.yml)
    words, skipped = load_words(args.words, alpha)
    train_pool, val_pool, fam_pool = split_samples(words, args.val_frac)
    log(f"words: {len(words)} samples ({len({w['text'] for w in words})} texts); train {len(train_pool)}, "
        f"unseen texts {len(val_pool)} ({sorted({w['text'] for w in val_pool})}), familiar-held-out samples {len(fam_pool)}")
    if args.all_data:
        train_pool = list(words)
        log("ALL-DATA mode: every sample is trained on, so the test numbers below are optimistic; the last step is exported")
    FAM_HONEST = len(fam_pool) >= 8 and not args.all_data
    if not FAM_HONEST:
        log("familiar test: too few texts written twice, so it re-uses training samples (optimistic) until more rounds exist")
        fam_pool = train_pool
    if skipped:
        log(f"NOT USED, characters missing from the model dictionary: {len(skipped)} samples {sorted(set(skipped))}")
    train_vocab = {t.lower() for w in train_pool for t in w["text"].split()}
    real = read_real_lines(args.real) if os.path.exists(args.real) else []
    log(f"real lines for testing: {len(real)}")


    workers = args.workers if args.workers >= 0 else (0 if dev == "mps" and os.name == "nt" else min(6, os.cpu_count() or 1))
    def make_set(pool, seed):
        ds = Lines(pool, args.val_lines, seed, alpha, fixed_pen=2.4)
        return [ds[i] for i in range(args.val_lines)] if pool else []

    val_set, fam_set = make_set(val_pool, 7777), make_set(fam_pool, 8888)

    # ───────────── model ─────────────
    net, mapping = load_torch(args.model)
    net.to(dev)
    n_train = sum(p.numel() for p in net.parameters() if p.requires_grad)
    assert {k for k, p in net.named_parameters() if p.requires_grad} == set(mapping), "trainable tensors must all be writable"
    log(f"model: {n_train / 1e6:.2f}M trainable parameters, {len(mapping)} tensors written back to the original graph")
    probe = torch.rand(1, 3, 48, 320, device=dev)
    with torch.no_grad():
        s = net(probe).sum(-1)
    SOFTMAXED = bool(torch.allclose(s, torch.ones_like(s), atol=1e-3))
    log("model output is", "probabilities (softmax already applied)" if SOFTMAXED else "logits")


    def log_probs(out):
        return torch.log(out.clamp_min(1e-8)) if SOFTMAXED else torch.log_softmax(out, -1)


    @torch.no_grad()
    def read_batch(model, x):
        return model(torch.from_numpy(x).to(dev)).float().cpu().numpy()


    @torch.no_grad()
    def evaluate(model):
        """Returns (cer on held-out synthetic lines, cer on real lines with the app's best-confidence pick, per-line readings)."""
        res = {}
        for key, ds in (("val", val_set), ("fam", fam_set)):
            if ds:
                e = n = 0
                for i in range(0, len(ds), 16):
                    chunk = ds[i:i + 16]
                    out = read_batch(model, batch_inputs([c[0] for c in chunk]))
                    for o, c in zip(out, chunk):
                        ee, nn = cer_counts(c[2], alpha.decode(o)[0])
                        e += ee; n += nn
                res[key] = e / n
        if real:
            e = n = 0
            rows = []
            for truth, strokes in real:
                lev_ = deskew(strokes)
                cands = []
                for pen in PENS:
                    g, w = render(lev_, pen)
                    o = read_batch(model, to_input(g, w)[None])[0]
                    cands.append(alpha.decode(o))
                text, _ = max(cands, key=lambda c: c[1])
                ee, nn = cer_counts(truth, text)
                e += ee; n += nn
                rows.append((truth, text, ee / nn))
            res["real"] = e / n
            res["rows"] = rows
        return res


    def line(r):
        g = lambda k: r.get(k, float("nan"))
        return (f"CER unseen words={g('val'):.3f} (acc {1 - g('val'):.0%})  familiar words={g('fam'):.3f} (acc {1 - g('fam'):.0%}"
                f"{'' if FAM_HONEST else ', optimistic'})  real lines={g('real'):.3f}")


    t0 = time.time()
    base = evaluate(net)
    log(f"BASE model  {line(base)}  ({time.time() - t0:.0f}s)")

    # ───────────── training ─────────────
    conv = [p for n_, p in net.named_parameters() if n_.startswith("Conv")]
    rest = [p for n_, p in net.named_parameters() if not n_.startswith("Conv")]
    opt = torch.optim.AdamW(
        [{"params": conv, "lr": args.lr * args.backbone_lr_mult}, {"params": rest, "lr": args.lr}], weight_decay=0.01)
    base_lrs = [g["lr"] for g in opt.param_groups]
    WARM = min(50, args.steps // 5)


    def set_lr(step):
        f = (step + 1) / WARM if step < WARM else 0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * (step - WARM) / max(1, args.steps - WARM)))
        for g, b in zip(opt.param_groups, base_lrs):
            g["lr"] = b * f


    train_set = Lines(train_pool, args.steps * args.batch, args.seed, alpha, augment=not args.no_augment)
    loader = torch.utils.data.DataLoader(train_set, batch_size=args.batch, shuffle=False, num_workers=workers,
                                         collate_fn=collate, persistent_workers=workers > 0)
    best = {"val": base.get("val", 9.0), "step": 0, "state": None, "res": base}
    net.eval()  # BatchNorm keeps its running statistics: batches are small and odd
    run_loss, t_start = [], time.time()
    for step, (x, tgt, tl, _) in enumerate(loader):
        set_lr(step)
        out = net(x.to(dev))
        lp = log_probs(out.float()).permute(1, 0, 2).cpu()
        il = torch.full((x.shape[0],), lp.shape[0], dtype=torch.long)
        loss = torch.nn.functional.ctc_loss(lp, tgt, il, tl, blank=0, zero_infinity=True)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0)
        opt.step()
        run_loss.append(float(loss.detach()))
        if dev == "mps" and (step + 1) % 10 == 0:
            torch.mps.empty_cache()  # hand cached GPU buffers back, or Activity Monitor shows 10+ GB
        if (step + 1) % 25 == 0:
            el = time.time() - t_start
            log(f"step {step + 1}/{args.steps} loss {np.mean(run_loss[-25:]):.3f} lr {opt.param_groups[1]['lr']:.2e} "
                f"{el / (step + 1):.2f}s/step eta {el / (step + 1) * (args.steps - step - 1) / 60:.0f} min")
        if (step + 1) % args.eval_every == 0 or step + 1 == args.steps:
            r = evaluate(net)
            mark = ""
            if args.all_data or r.get("val", 9.0) < best["val"]:
                best.update(val=r["val"], step=step + 1, res=r, state={k: v.detach().cpu().clone() for k, v in net.named_parameters()})
                mark = "  <- best"
            log(f"EVAL step {step + 1}  {line(r)}{mark}")

    # ───────────── export ─────────────
    if best["state"] is None:
        log("RESULT: no checkpoint beat the base model on held-out words; nothing exported.")
        sys.exit(0)
    with torch.no_grad():
        for k, p in net.named_parameters():
            p.copy_(best["state"][k].to(p.device))
    out_onnx = os.path.join(args.out, "cyr-medium-user.onnx")
    save_onnx(args.model, net.cpu(), mapping, out_onnx)
    net.to(dev)
    import shutil
    shutil.copy(args.yml, os.path.join(args.out, "cyr-medium-user.yml"))

    # The exact deployment path: the new file through onnxruntime.
    sess = ort.InferenceSession(out_onnx, providers=["CPUExecutionProvider"])
    e = n = 0
    rows = []
    worst = 0.0
    for truth, strokes in real:
        lev_ = deskew(strokes)
        cands = []
        for pen in PENS:
            g, w = render(lev_, pen)
            x = to_input(g, w)[None]
            o = sess.run(None, {"x": x})[0][0]
            worst = max(worst, float(np.abs(o - read_batch(net, x)[0]).max()))
            cands.append(alpha.decode(o))
        text, _ = max(cands, key=lambda c: c[1])
        ee, nn = cer_counts(truth, text)
        e += ee; n += nn
        rows.append((truth, text, ee / nn))
    log(f"EXPORTED {out_onnx}: onnxruntime vs torch max diff {worst:.2e}; real lines CER through onnxruntime {e / max(n, 1):.3f}")

    # ───────────── report ─────────────
    rep = [f"Smart Ink fine-tuning report, {time.strftime('%Y-%m-%d %H:%M')}", "",
           f"device {dev}, steps {args.steps}, best step {best['step']}, {time.time() - t_start:.0f}s of training",
           f"samples {len(words)} (train {len(train_pool)}, held-out {len(val_pool)}), not used: {sorted(set(skipped))}",
           f"base:  {line(base)}", f"tuned: {line(best['res'])}", f"tuned through onnxruntime: real lines {e / max(n, 1):.3f}", ""]
    for (truth, btext, bc), (_, ttext, tc) in zip(base.get("rows", []), rows):
        shares = any(w.strip('.,?!:;«»()"„“—-').lower() in train_vocab for w in truth.split())
        rep += [f"{'[shares words with training] ' if shares else '[all words unseen]         '}{truth}",
                f"    before ({bc:.2f}): {btext}", f"    after  ({tc:.2f}): {ttext}"]
    open(os.path.join(args.out, "report.txt"), "w", encoding="utf8").write("\n".join(rep) + "\n")
    log("\n".join(rep))
    log("DONE. Send out/report.txt (and out/log.txt) back; the model file is out/cyr-medium-user.onnx")



if __name__ == "__main__":
    main()
