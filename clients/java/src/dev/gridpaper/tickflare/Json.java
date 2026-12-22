package dev.gridpaper.tickflare;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * As much JSON as the room's frames need: objects are {@code Map<String, Object>}, arrays are
 * {@code List<Object>}, numbers are {@code Double}, and the rest is what you expect.
 */
final class Json {
    private final String text;
    private int at;

    private Json(String text) {
        this.text = text;
    }

    static Object parse(String text) {
        Json json = new Json(text);
        Object value = json.value(0);
        json.space();
        if (json.at != text.length()) throw json.wrong();
        return value;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> parseObject(String text) {
        if (parse(text) instanceof Map<?, ?> map) return (Map<String, Object>) map;
        throw new IllegalArgumentException("Not a JSON object");
    }

    static String quote(String value) {
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '"' || c == '\\') out.append('\\').append(c);
            else if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
            else out.append(c);
        }
        return out.append('"').toString();
    }

    /** What {@code target} becomes with {@code patch}: see "Patches" in the protocol. Changes neither. */
    static Map<String, Object> patched(Object target, Map<?, ?> patch) {
        Map<String, Object> result = new LinkedHashMap<>();
        if (target instanceof Map<?, ?> map) map.forEach((key, value) -> result.put((String) key, value));
        patch.forEach((name, change) -> {
            String key = (String) name;
            if (change instanceof Number) result.remove(key);
            else result.put(key, changed(result.get(key), change));
        });
        return result;
    }

    private static Object changed(Object old, Object change) {
        if (change instanceof Map<?, ?> nested) return patched(old, nested);
        List<?> list = (List<?>) change;
        if (list.size() == 1) return list.get(0);
        // An array: what became of its elements, by index, and how long it is now.
        List<Object> result = old instanceof List<?> before ? new ArrayList<>(before) : new ArrayList<>();
        int length = ((Number) list.get(1)).intValue();
        while (result.size() > length) result.remove(result.size() - 1);
        while (result.size() < length) result.add(null);
        ((Map<?, ?>) list.get(0)).forEach((index, element) -> {
            int i = Integer.parseInt((String) index);
            result.set(i, changed(result.get(i), element));
        });
        return result;
    }

    private Object value(int depth) {
        if (depth > 200) throw wrong();
        space();
        char c = peek();
        switch (c) {
            case '{': {
                Map<String, Object> map = new LinkedHashMap<>();
                at++;
                space();
                if (peek() == '}') {
                    at++;
                    return map;
                }
                while (true) {
                    space();
                    String key = string();
                    space();
                    expect(':');
                    map.put(key, value(depth + 1));
                    space();
                    if (peek() == '}') break;
                    expect(',');
                }
                at++;
                return map;
            }
            case '[': {
                List<Object> list = new ArrayList<>();
                at++;
                space();
                if (peek() == ']') {
                    at++;
                    return list;
                }
                while (true) {
                    list.add(value(depth + 1));
                    space();
                    if (peek() == ']') break;
                    expect(',');
                }
                at++;
                return list;
            }
            case '"':
                return string();
            case 't':
                return word("true", true);
            case 'f':
                return word("false", false);
            case 'n':
                return word("null", null);
            default: {
                int from = at;
                while (at < text.length() && "+-.eE0123456789".indexOf(text.charAt(at)) >= 0) at++;
                if (at == from) throw wrong();
                return Double.valueOf(text.substring(from, at));
            }
        }
    }

    private String string() {
        expect('"');
        StringBuilder out = new StringBuilder();
        while (true) {
            char c = peek();
            at++;
            if (c == '"') return out.toString();
            if (c != '\\') {
                out.append(c);
                continue;
            }
            char escaped = peek();
            at++;
            switch (escaped) {
                case 'b' -> out.append('\b');
                case 'f' -> out.append('\f');
                case 'n' -> out.append('\n');
                case 'r' -> out.append('\r');
                case 't' -> out.append('\t');
                case 'u' -> {
                    if (at + 4 > text.length()) throw wrong();
                    out.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
                    at += 4;
                }
                default -> out.append(escaped);
            }
        }
    }

    private Object word(String word, Object value) {
        if (!text.startsWith(word, at)) throw wrong();
        at += word.length();
        return value;
    }

    private void space() {
        while (at < text.length() && " \t\r\n".indexOf(text.charAt(at)) >= 0) at++;
    }

    private char peek() {
        if (at >= text.length()) throw wrong();
        return text.charAt(at);
    }

    private void expect(char c) {
        if (peek() != c) throw wrong();
        at++;
    }

    private IllegalArgumentException wrong() {
        return new IllegalArgumentException("Not JSON at character " + at);
    }
}
