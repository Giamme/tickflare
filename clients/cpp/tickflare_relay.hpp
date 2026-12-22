// A Tickflare relay room, in C++17 and in one header. It has no dependencies, throws nothing and
// needs no RTTI, so it also builds inside a game engine that turns both off.
//
// It does not open the connection: every engine has a WebSocket of its own. Hand RelaySession what
// yours receives, and give it two functions to send with. tickflare_relay_lws.hpp does that for
// libwebsockets. All of it belongs on one thread, yours.
//
// The protocol: https://tickflare.gridpaper.dev/reference/protocol#relay-rooms
#pragma once

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <map>
#include <random>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace tickflare {

using Bytes = std::vector<std::uint8_t>;

// ---------------------------------------------------------------------------------------- frames

/// Addressed to everyone else who is connected.
constexpr std::uint16_t kEveryone = 0;

/// What a frame holds: the connection it is from, and where in it the packets are.
struct RelayFrame {
    std::uint16_t link = 0;
    std::vector<std::pair<const std::uint8_t*, std::size_t>> packets;
};

/// A frame that takes `packets` to the connection `link`.
inline Bytes encode_relay_frame(std::uint16_t link, const std::vector<Bytes>& packets) {
    const bool single = packets.size() == 1;
    Bytes frame = {0xa1, static_cast<std::uint8_t>(single ? 0 : 1), static_cast<std::uint8_t>(link & 0xff),
                   static_cast<std::uint8_t>(link >> 8)};
    std::size_t length = frame.size();
    for (const Bytes& packet : packets) length += packet.size() + (single ? 0 : 4);
    frame.reserve(length);
    for (const Bytes& packet : packets) {
        if (!single) {
            for (int shift = 0; shift < 32; shift += 8) frame.push_back(static_cast<std::uint8_t>((packet.size() >> shift) & 0xff));
        }
        frame.insert(frame.end(), packet.begin(), packet.end());
    }
    return frame;
}

/// Reads a frame. The packets point into `data`. False if it is not one.
inline bool decode_relay_frame(const std::uint8_t* data, std::size_t size, RelayFrame& out) {
    if (size < 4 || data[0] != 0xa1 || data[1] > 1) return false;
    out.link = static_cast<std::uint16_t>(data[2] | (data[3] << 8));
    out.packets.clear();
    if (data[1] == 0) {
        out.packets.emplace_back(data + 4, size - 4);
        return true;
    }
    for (std::size_t at = 4; at < size;) {
        if (size - at < 4) return false;
        const std::size_t length = static_cast<std::size_t>(data[at]) | static_cast<std::size_t>(data[at + 1]) << 8 |
                                   static_cast<std::size_t>(data[at + 2]) << 16 | static_cast<std::size_t>(data[at + 3]) << 24;
        at += 4;
        if (length > size - at) return false;
        out.packets.emplace_back(data + at, length);
        at += length;
    }
    return true;
}

// ------------------------------------------------------------------------------------------ JSON

/// As much JSON as the room's frames need.
struct Json {
    enum class Kind { Null, Boolean, Number, String, Array, Object };
    Kind kind = Kind::Null;
    bool boolean = false;
    double number = 0;
    std::string string;
    /// The elements of an array, or the values of an object.
    std::vector<Json> items;
    /// The names of an object's values, in the same order.
    std::vector<std::string> names;

    /// The value under `name`, or null if this is no object or has none.
    const Json* find(std::string_view name) const {
        for (std::size_t i = 0; i < names.size(); i++) {
            if (names[i] == name) return &items[i];
        }
        return nullptr;
    }
    std::string text(std::string_view name) const {
        const Json* value = find(name);
        return value && value->kind == Kind::String ? value->string : std::string();
    }
    std::int64_t whole(std::string_view name) const {
        const Json* value = find(name);
        return value && value->kind == Kind::Number ? static_cast<std::int64_t>(value->number) : 0;
    }
    bool truth(std::string_view name) const {
        const Json* value = find(name);
        return value && value->kind == Kind::Boolean && value->boolean;
    }

    void set(const std::string& name, Json value) {
        for (std::size_t i = 0; i < names.size(); i++) {
            if (names[i] == name) {
                items[i] = std::move(value);
                return;
            }
        }
        names.push_back(name);
        items.push_back(std::move(value));
    }
    void remove(std::string_view name) {
        for (std::size_t i = 0; i < names.size(); i++) {
            if (names[i] != name) continue;
            names.erase(names.begin() + static_cast<std::ptrdiff_t>(i));
            items.erase(items.begin() + static_cast<std::ptrdiff_t>(i));
            return;
        }
    }

    /// Reads `text`. False if it is not JSON.
    static bool parse(std::string_view text, Json& out) {
        Reader reader{text, 0};
        out = Json();
        if (!reader.value(out, 0)) return false;
        reader.space();
        return reader.at == text.size();
    }

    static std::string quote(std::string_view text) {
        std::string out = "\"";
        for (const char c : text) {
            if (c == '"' || c == '\\') {
                out += '\\';
                out += c;
            } else if (static_cast<unsigned char>(c) < 0x20) {
                char escaped[8];
                std::snprintf(escaped, sizeof escaped, "\\u%04x", static_cast<unsigned>(c));
                out += escaped;
            } else {
                out += c;
            }
        }
        return out + '"';
    }

    /// Changes this value as `patch` says: see "Patches" in the protocol. False if it is not one.
    bool apply(const Json& patch) {
        if (patch.kind != Kind::Object) return false;
        if (kind != Kind::Object) {
            *this = Json();
            kind = Kind::Object;
        }
        for (std::size_t i = 0; i < patch.names.size(); i++) {
            const Json& change = patch.items[i];
            if (change.kind == Kind::Number) {
                remove(patch.names[i]);
                continue;
            }
            const Json* old = find(patch.names[i]);
            Json value = old ? *old : Json();
            if (!value.become(change)) return false;
            set(patch.names[i], std::move(value));
        }
        return true;
    }

private:
    bool become(const Json& change) {
        if (change.kind == Kind::Object) return apply(change);
        if (change.kind != Kind::Array) return false;
        if (change.items.size() == 1) {
            const Json value = change.items[0];
            *this = value;
            return true;
        }
        // An array: what became of its elements, by index, and how long it is now.
        if (change.items.size() != 2 || change.items[0].kind != Kind::Object || change.items[1].kind != Kind::Number) return false;
        const double length = change.items[1].number;
        if (!(length >= 0 && length <= 1e7)) return false;
        if (kind != Kind::Array) {
            *this = Json();
            kind = Kind::Array;
        }
        items.resize(static_cast<std::size_t>(length));
        const Json& elements = change.items[0];
        for (std::size_t i = 0; i < elements.names.size(); i++) {
            const std::size_t index = std::strtoul(elements.names[i].c_str(), nullptr, 10);
            if (index >= items.size() || !items[index].become(elements.items[i])) return false;
        }
        return true;
    }

    struct Reader {
        std::string_view text;
        std::size_t at;

        void space() {
            while (at < text.size() && (text[at] == ' ' || text[at] == '\t' || text[at] == '\n' || text[at] == '\r')) at++;
        }
        bool take(char c) {
            if (at >= text.size() || text[at] != c) return false;
            at++;
            return true;
        }
        bool word(std::string_view expected) {
            if (text.substr(at, expected.size()) != expected) return false;
            at += expected.size();
            return true;
        }
        bool value(Json& out, int depth) {
            if (depth > 200) return false;
            space();
            if (at >= text.size()) return false;
            switch (text[at]) {
                case '{':
                    at++;
                    out.kind = Kind::Object;
                    space();
                    if (take('}')) return true;
                    do {
                        std::string name;
                        space();
                        if (!quoted(name)) return false;
                        space();
                        if (!take(':')) return false;
                        Json item;
                        if (!value(item, depth + 1)) return false;
                        out.set(name, std::move(item));
                        space();
                    } while (take(','));
                    return take('}');
                case '[':
                    at++;
                    out.kind = Kind::Array;
                    space();
                    if (take(']')) return true;
                    do {
                        out.items.emplace_back();
                        if (!value(out.items.back(), depth + 1)) return false;
                        space();
                    } while (take(','));
                    return take(']');
                case '"':
                    out.kind = Kind::String;
                    return quoted(out.string);
                case 't':
                    out.kind = Kind::Boolean;
                    out.boolean = true;
                    return word("true");
                case 'f':
                    out.kind = Kind::Boolean;
                    return word("false");
                case 'n':
                    return word("null");
                default: {
                    const std::size_t from = at;
                    while (at < text.size() && std::string_view("+-.eE0123456789").find(text[at]) != std::string_view::npos) at++;
                    const std::string digits(text.substr(from, at - from));
                    char* end = nullptr;
                    out.kind = Kind::Number;
                    out.number = std::strtod(digits.c_str(), &end);
                    return !digits.empty() && end == digits.c_str() + digits.size();
                }
            }
        }
        bool hex(unsigned& code) {
            if (text.size() - at < 4) return false;
            code = 0;
            for (int i = 0; i < 4; i++) {
                const char c = text[at++];
                const int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
                if (digit < 0) return false;
                code = code * 16 + static_cast<unsigned>(digit);
            }
            return true;
        }
        bool quoted(std::string& out) {
            if (!take('"')) return false;
            while (at < text.size()) {
                const char c = text[at++];
                if (c == '"') return true;
                if (c != '\\') {
                    out += c;
                    continue;
                }
                if (at >= text.size()) return false;
                const char escaped = text[at++];
                switch (escaped) {
                    case 'b': out += '\b'; break;
                    case 'f': out += '\f'; break;
                    case 'n': out += '\n'; break;
                    case 'r': out += '\r'; break;
                    case 't': out += '\t'; break;
                    case 'u': {
                        unsigned code = 0;
                        if (!hex(code)) return false;
                        unsigned low = 0;
                        if (code >= 0xd800 && code < 0xdc00 && word("\\u")) {
                            if (!hex(low)) return false;
                            code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                        }
                        utf8(out, code);
                        break;
                    }
                    default: out += escaped;
                }
            }
            return false;
        }
        static void utf8(std::string& out, unsigned code) {
            if (code < 0x80) {
                out += static_cast<char>(code);
            } else if (code < 0x800) {
                out += static_cast<char>(0xc0 | (code >> 6));
                out += static_cast<char>(0x80 | (code & 0x3f));
            } else if (code < 0x10000) {
                out += static_cast<char>(0xe0 | (code >> 12));
                out += static_cast<char>(0x80 | ((code >> 6) & 0x3f));
                out += static_cast<char>(0x80 | (code & 0x3f));
            } else {
                out += static_cast<char>(0xf0 | ((code >> 18) & 0x07));
                out += static_cast<char>(0x80 | ((code >> 12) & 0x3f));
                out += static_cast<char>(0x80 | ((code >> 6) & 0x3f));
                out += static_cast<char>(0x80 | (code & 0x3f));
            }
        }
    };
};

// --------------------------------------------------------------------------------------- session

/// Someone with a seat in the room. `name` is empty if the server gave none.
struct RelayPlayer {
    std::string id;
    std::string name;
    bool connected = false;
};

/// What the room knows of a save. An empty `id` means that there is none; `at` is in epoch milliseconds.
struct RelaySave {
    std::string id;
    std::int64_t size = 0;
    std::string sha256;
    std::string by;
    std::int64_t at = 0;
};

/// What the session tells the game. Leave out what you do not need.
struct RelayEvents {
    /// A packet from another player. Good until this returns.
    std::function<void(const std::string& from, const std::uint8_t* data, std::size_t size)> on_packet;
    /// A line to another player is open. Whatever runs over it starts from the beginning.
    std::function<void(const std::string& player)> on_link;
    /// The line to another player is gone, and what was on its way over it is lost.
    std::function<void(const std::string& player)> on_unlink;
    /// The host changed, or whether the game is up did. `host` is empty while nobody is. If it is
    /// this player and `running` is false, bring the game up and call `set_running(true)`.
    std::function<void(const std::string& host, bool running)> on_host;
    /// Someone joined, dropped, came back or left.
    std::function<void(const std::vector<RelayPlayer>& players)> on_players;
    /// The latest save is another one.
    std::function<void(const RelaySave& save)> on_save;
};

/// How the session reaches your WebSocket. Each may queue, but has to keep the order of the calls.
struct RelaySocket {
    std::function<void(const std::string& message)> send_text;
    std::function<void(const std::uint8_t* data, std::size_t size)> send_binary;
    /// The connection is no good any more. Close it, and call `closed` with 1006.
    std::function<void()> drop;
};

/// What to do after a connection has closed.
struct RelayRetry {
    /// Whether to connect again. If not, the room will not have this player, or does not want them back.
    bool again = false;
    /// How long to wait first.
    std::uint32_t delay_ms = 0;
    /// If not empty: the room the player was moved to. Connect there instead.
    std::string room;
};

/// Speaks the protocol of a relay room over a WebSocket of yours.
class RelaySession {
public:
    /// How a request ended: an empty reason if the room did it, or why not.
    using Answer = std::function<void(const std::string& reason)>;

    /// `batch_ms` is how long packets may be held back to go out as one frame, which costs less.
    /// 10 to 20 suits most games; 0 sends each at once.
    RelaySession(RelayEvents events, RelaySocket socket, std::uint32_t batch_ms = 0)
        : events_(std::move(events)), socket_(std::move(socket)), batch_ms_(batch_ms) {}

    // What your WebSocket tells the session.

    /// Connected. The room speaks first.
    void opened() {
        forget();
        open_ = true;
        unanswered_ = false;
        ping_at_ = now_ + kPingMs;
    }

    /// A whole text message arrived.
    void received_text(std::string_view message) {
        if (!open_) return;
        unanswered_ = false;
        if (message == "pong") return;
        Json json;
        if (!Json::parse(message, json)) return drop();
        handle(json);
    }

    /// A whole binary message arrived.
    void received_binary(const std::uint8_t* data, std::size_t size) {
        if (!open_) return;
        unanswered_ = false;
        RelayFrame frame;
        if (!decode_relay_frame(data, size, frame)) return drop();
        std::string from;
        for (const auto& [player, link] : links_) {
            if (link == frame.link) from = player;
        }
        // The room says who is connected before it passes on anything of theirs.
        if (from.empty() || !events_.on_packet) return;
        for (const auto& [packet, length] : frame.packets) events_.on_packet(from, packet, length);
    }

    /// Closed, with the close code, or could not connect: with the HTTP status if the server
    /// answered with one, or else 1006. Tells what to do next.
    RelayRetry closed(int code, const std::string& reason) {
        open_ = false;
        forget();
        RelayRetry retry;
        // 4xx: the token is no good, or there is no such room. But for "too slow" and "too often".
        if (code >= 400 && code < 500 && code != 408 && code != 429) return retry;
        if (wrong_room_ || (code >= 4000 && code < 4100 && code != 4004)) return retry;
        retry.again = true;
        if (code == 4004) {
            retry.room = reason;
            return retry;
        }
        const std::uint32_t backoff = attempt_ < 5 ? 250u << attempt_ : 5000u;
        attempt_++;
        retry.delay_ms = backoff / 2 + static_cast<std::uint32_t>(random_()) % (backoff / 2);
        return retry;
    }

    /// Call every frame, after handing over what has arrived, with a clock in milliseconds that only
    /// goes forward.
    void update(std::int64_t now_ms) {
        now_ = now_ms;
        if (!open_) return;
        if (!held_.empty() && now_ >= flush_at_) flush();
        if (now_ < ping_at_) return;
        if (unanswered_) return drop();
        unanswered_ = true;
        ping_at_ = now_ + kPingMs;
        socket_.send_text("ping");
    }

    // What the game asks of it.

    /// Sends a packet to a player. False if there is no line to send it on, or it is longer than `max_packet()`.
    bool send(const std::uint8_t* data, std::size_t size, const std::string& player) {
        const auto line = links_.find(player);
        // By the number of the line, for the host too: if the role or the connection is another by
        // the time this arrives, the packet was not for that one.
        return line != links_.end() && player != you_ && post(line->second, data, size);
    }

    /// Sends a packet to the host.
    bool send(const std::uint8_t* data, std::size_t size) { return send(data, size, host_); }

    /// Sends a packet to everyone else who is connected when it arrives at the room.
    bool send_all(const std::uint8_t* data, std::size_t size) { return welcome_ && post(kEveryone, data, size); }

    /// With batching: sends what is held back, now.
    void flush() {
        std::vector<std::pair<std::uint16_t, Held>> held;
        held.swap(held_);
        for (const auto& [link, packets] : held) {
            const Bytes frame = encode_relay_frame(link, packets.packets);
            socket_.send_binary(frame.data(), frame.size());
        }
    }

    /// The host says whether the game is up. Refused with `not_host` for anyone else.
    void set_running(bool running, Answer answer = {}) {
        command(std::string("{\"k\":\"running\",\"on\":") + (running ? "true}" : "false}"), std::move(answer));
    }
    /// Asks to be the host, while nobody is. Refused with `host_taken` or `may_not_host`.
    void claim_host(Answer answer = {}) { command("{\"k\":\"host\"}", std::move(answer)); }
    /// The host hands the role to another player who is connected. Save the game first.
    void give_host(const std::string& player, Answer answer = {}) {
        command("{\"k\":\"give\",\"to\":" + Json::quote(player) + "}", std::move(answer));
    }
    /// Gives up the seat, and with it the role of host. The room then closes the connection.
    void leave(Answer answer = {}) {
        request([](std::int64_t id) { return "{\"t\":\"leave\",\"id\":" + std::to_string(id) + "}"; }, std::move(answer));
    }

    /// Whether the room has let this player in, and the connection stands.
    bool connected() const { return welcome_; }
    const std::string& you() const { return you_; }
    /// The host, or empty while there is none or it is not known.
    const std::string& host() const { return host_; }
    bool hosting() const { return welcome_ && host_ == you_; }
    bool running() const { return running_; }
    const std::vector<RelayPlayer>& players() const { return players_; }
    const RelaySave& latest_save() const { return save_; }
    std::size_t max_packet() const { return max_packet_; }

private:
    static constexpr std::int64_t kPingMs = 25'000;

    struct Held {
        std::vector<Bytes> packets;
        std::size_t bytes = 0;
    };

    bool post(std::uint16_t link, const std::uint8_t* data, std::size_t size) {
        if (size > max_packet_) return false;
        Bytes packet(data, data + size);
        if (batch_ms_ == 0) {
            const Bytes frame = encode_relay_frame(link, {std::move(packet)});
            socket_.send_binary(frame.data(), frame.size());
            return true;
        }
        // What goes to everyone and what goes to one of them stay in order: only one kind waits.
        if (!held_.empty() && (held_.front().first == kEveryone) != (link == kEveryone)) flush();
        auto held = std::find_if(held_.begin(), held_.end(), [&](const auto& one) { return one.first == link; });
        if (held != held_.end() && held->second.bytes + size + 4 > max_packet_) {
            flush();
            held = held_.end();
        }
        if (held_.empty()) flush_at_ = now_ + batch_ms_;
        if (held == held_.end()) held = held_.insert(held_.end(), {link, Held()});
        held->second.bytes += size + 4;
        held->second.packets.push_back(std::move(packet));
        return true;
    }

    void command(const std::string& data, Answer answer) {
        request([&](std::int64_t id) { return "{\"t\":\"cmd\",\"id\":" + std::to_string(id) + ",\"data\":" + data + "}"; }, std::move(answer));
    }

    template <typename Message>
    void request(Message message, Answer answer) {
        if (!welcome_) {
            if (answer) answer("not_connected");
            return;
        }
        // In the order they were asked for: a packet held back goes before a role that is handed over.
        flush();
        const std::int64_t id = next_id_++;
        asked_[id] = std::move(answer);
        socket_.send_text(message(id));
    }

    void answered(std::int64_t id, const std::string& reason) {
        const auto found = asked_.find(id);
        if (found == asked_.end()) return;
        const Answer answer = std::move(found->second);
        asked_.erase(found);
        if (answer) answer(reason);
    }

    void handle(const Json& message) {
        const std::string type = message.text("t");
        if (type == "welcome") {
            attempt_ = 0;
            you_ = message.text("you");
            seq_ = message.whole("seq");
            set_players(message);
            const Json* state = message.find("state");
            view_ = state ? *state : Json();
            show();
        } else if (type == "state") {
            seq_ = message.whole("seq");
            const Json* state = message.find("state");
            view_ = state ? *state : Json();
            show();
        } else if (type == "patch") {
            const Json* patch = message.find("p");
            // A patch of a view this client does not hold: start again from the whole of it.
            if ((message.find("from") && message.whole("from") != seq_) || !patch || !view_.apply(*patch)) return drop();
            seq_ = message.whole("seq");
            show();
        } else if (type == "presence") {
            set_players(message);
        } else if (type == "ack") {
            answered(message.whole("id"), "");
        } else if (type == "reject") {
            answered(message.whole("id"), message.text("reason"));
        }
    }

    void set_players(const Json& message) {
        const auto read = [](const Json& json) { return RelayPlayer{json.text("id"), json.text("name"), json.truth("connected")}; };
        if (const Json* all = message.find("players")) {
            players_.clear();
            for (const Json& one : all->items) players_.push_back(read(one));
        } else {
            if (const Json* gone = message.find("gone")) {
                for (const Json& id : gone->items) {
                    players_.erase(std::remove_if(players_.begin(), players_.end(), [&](const RelayPlayer& player) { return player.id == id.string; }),
                                   players_.end());
                }
            }
            if (const Json* set = message.find("set")) {
                for (const Json& one : set->items) {
                    const RelayPlayer next = read(one);
                    const auto known = std::find_if(players_.begin(), players_.end(), [&](const RelayPlayer& player) { return player.id == next.id; });
                    if (known == players_.end()) players_.push_back(next);
                    else *known = next;
                }
            }
        }
        if (events_.on_players) events_.on_players(players_);
    }

    /// Takes in the view, and tells what is new in it.
    void show() {
        const Json* links = view_.find("links");
        if (view_.whole("relay") != 1 || !links) {
            // Not a relay room, or one that speaks a later version.
            wrong_room_ = true;
            return drop();
        }
        std::map<std::string, std::uint16_t> next;
        for (std::size_t i = 0; i < links->names.size(); i++) next[links->names[i]] = static_cast<std::uint16_t>(links->items[i].number);
        const auto line = [](const std::map<std::string, std::uint16_t>& in, const std::string& player) {
            const auto found = in.find(player);
            return found == in.end() ? 0 : static_cast<int>(found->second);
        };
        const bool fresh = !welcome_ || line(links_, you_) != line(next, you_);
        // Held for a line as it was: on a new one they would be the middle of something.
        if (fresh) held_.clear();
        std::vector<std::string> gone;
        std::vector<std::string> come;
        for (const auto& [player, link] : links_) {
            if (player == you_ || (!fresh && line(next, player) == link)) continue;
            gone.push_back(player);
            const std::uint16_t number = link;
            held_.erase(std::remove_if(held_.begin(), held_.end(), [&](const auto& one) { return one.first == number; }), held_.end());
        }
        for (const auto& [player, link] : next) {
            if (player != you_ && (fresh || line(links_, player) != link)) come.push_back(player);
        }
        const std::string host = view_.text("host");
        const bool running = view_.truth("running");
        const bool hosted = host != host_ || running != running_;
        RelaySave save;
        if (const Json* json = view_.find("save"); json && json->kind == Json::Kind::Object) {
            save = {json->text("id"), json->whole("size"), json->text("sha256"), json->text("by"), json->whole("at")};
        }
        // The same one again after a reconnect is no news.
        const bool saved = !save.id.empty() && save.id != told_save_;
        if (saved) told_save_ = save.id;

        // Told once everything is as the room says, so that the getters agree with what is told.
        welcome_ = true;
        links_ = std::move(next);
        host_ = host;
        running_ = running;
        save_ = save;
        max_packet_ = static_cast<std::size_t>(view_.whole("maxPacket"));
        if (events_.on_unlink) for (const std::string& player : gone) events_.on_unlink(player);
        if (events_.on_link) for (const std::string& player : come) events_.on_link(player);
        if (hosted && events_.on_host) events_.on_host(host, running);
        if (saved && events_.on_save) events_.on_save(save);
    }

    /// No connection: no lines, and no answers to what was asked on it.
    void forget() {
        const std::map<std::string, std::uint16_t> links = std::move(links_);
        const std::map<std::int64_t, Answer> asked = std::move(asked_);
        const bool hosted = !host_.empty() || running_;
        links_.clear();
        asked_.clear();
        held_.clear();
        host_.clear();
        running_ = false;
        welcome_ = false;
        save_ = RelaySave();
        max_packet_ = 0;
        for (const auto& [id, answer] : asked) if (answer) answer("disconnected");
        if (events_.on_unlink) for (const auto& [player, link] : links) if (player != you_) events_.on_unlink(player);
        if (hosted && events_.on_host) events_.on_host("", false);
    }

    void drop() {
        open_ = false;
        if (socket_.drop) socket_.drop();
    }

    RelayEvents events_;
    RelaySocket socket_;
    std::uint32_t batch_ms_;
    /// So that players who all lost their connection at once do not all come back at once.
    std::minstd_rand random_{static_cast<std::minstd_rand::result_type>(std::chrono::high_resolution_clock::now().time_since_epoch().count())};
    std::int64_t now_ = 0;
    std::int64_t ping_at_ = 0;
    std::int64_t flush_at_ = 0;
    bool open_ = false;
    bool welcome_ = false;
    bool unanswered_ = false;
    bool wrong_room_ = false;
    int attempt_ = 0;
    std::int64_t next_id_ = 1;
    std::int64_t seq_ = 0;
    Json view_;
    std::string you_;
    std::string host_;
    bool running_ = false;
    std::size_t max_packet_ = 0;
    RelaySave save_;
    std::string told_save_;
    std::vector<RelayPlayer> players_;
    std::map<std::string, std::uint16_t> links_;
    std::map<std::int64_t, Answer> asked_;
    std::vector<std::pair<std::uint16_t, Held>> held_;
};

/// The address to connect to: `room` with the version of the protocol and, if it is not empty, a
/// join token, which goes in as it is: Tickflare's have no character that needs escaping.
inline std::string relay_address(const std::string& room, const std::string& token = {}) {
    std::string address = room + (room.find('?') == std::string::npos ? "?" : "&") + "v=5";
    if (!token.empty()) address += "&token=" + token;
    return address;
}

/// `room` with another room's id in place of its own: where a player goes who was moved.
inline std::string moved_room(const std::string& room, const std::string& id) {
    const std::string path = room.substr(0, room.find('?'));
    const std::size_t slash = path.rfind('/');
    return slash == std::string::npos ? room : path.substr(0, slash + 1) + id + room.substr(path.size());
}

/// The id of the room at this address: the end of its path.
inline std::string room_id(const std::string& room) {
    const std::string path = room.substr(0, room.find('?'));
    return path.substr(path.rfind('/') + 1);
}

}  // namespace tickflare
