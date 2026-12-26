import { useEffect, useState } from "react";

/**
 * Chinese in simplified characters: speech recognition and Gemini sometimes write Mandarin in traditional ones
 * (above all for speakers from Taiwan or Hong Kong), whatever they are asked. OpenCC converts them, loaded only once
 * a Chinese line is there. Japanese (kana) and Korean (hangul) lines are left as they are, so are Japanese videos.
 */
let convert: ((text: string) => string) | null = null;
let loading: Promise<void> | null = null;

const HAN = /\p{Script=Han}/u;
const NOT_CHINESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function looksChinese(text: string, language = "") {
    if (language && language !== "zh") return false;
    return HAN.test(text) && !NOT_CHINESE.test(text);
}

function load() {
    loading ??= import("opencc-js/t2cn").then((OpenCC) => {
        convert = OpenCC.Converter({ from: "tw", to: "cn" });
    }).catch(() => { loading = null; });
    return loading;
}

export function toSimplified(text: string, language = "") {
    return convert && looksChinese(text, language) ? convert(text) : text;
}

/** toSimplified for a component: shows the text as it is until the converter has loaded, then again converted. */
export function useSimplified(texts: string[], language = "") {
    const [ready, setReady] = useState(Boolean(convert));
    const wanted = !ready && texts.some((text) => looksChinese(text, language));
    useEffect(() => {
        if (wanted) void load().then(() => setReady(Boolean(convert)));
    }, [wanted]);
    return (text: string) => toSimplified(text, language);
}
