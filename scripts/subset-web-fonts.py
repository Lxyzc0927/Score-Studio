"""仅为静态网页版裁剪字体，保留本地版的完整字库。"""
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont


def main():
    root = Path(__file__).resolve().parents[1]
    web = root / "dist"
    if 'data-edition="web"' not in (web / "index.html").read_text(encoding="utf-8"):
        raise SystemExit("请先运行 npm run build:web")

    # 同时覆盖动态生成的数字、调号、力度标记和音色搜索结果。
    chars = set(range(32, 256))
    chars.update(map(ord, "♯♭♮♩♪♫𝄞𝄢−–—×…"))
    for item in web.rglob("*"):
        if item.suffix in {".js", ".html", ".json", ".css", ".musicxml"} and "vendor" not in item.parts:
            chars.update(map(ord, item.read_text(encoding="utf-8")))

    for original in (root / "public" / "fonts").glob("Noto*.ttf"):
        target = web / "fonts" / original.name
        options = subset.Options()
        options.name_IDs = ["*"]
        with TTFont(original) as font:
            expected = set(font.getBestCmap()).intersection(chars)
            shrink = subset.Subsetter(options)
            shrink.populate(unicodes=expected)
            shrink.subset(font)
            font.save(target)
        with TTFont(target) as result:
            if not expected.issubset(result.getBestCmap()):
                raise ValueError(f"{target.name} 缺少网页所需字符")
        print(f"{original.name} {original.stat().st_size} -> {target.stat().st_size}")


if __name__ == "__main__":
    main()
