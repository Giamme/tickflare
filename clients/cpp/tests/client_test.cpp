// The client against the test vectors and, on TICKFLARE_TEST_URL, a real room.
#include <chrono>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <memory>
#include <sstream>
#include <thread>

#include "../tickflare_relay_lws.hpp"

using namespace tickflare;

static int checks = 0;
static int failed = 0;

static void check(const std::string& what, bool ok) {
    checks++;
    if (ok) return;
    failed++;
    std::cout << "FAILED: " << what << "\n";
}

static std::string hex(const std::uint8_t* data, std::size_t size) {
    std::string out;
    char pair[3];
    for (std::size_t i = 0; i < size; i++) {
        std::snprintf(pair, sizeof pair, "%02x", data[i]);
        out += pair;
    }
    return out;
}
static Bytes unhex(const std::string& text) {
    Bytes out;
    for (std::size_t i = 0; i + 1 < text.size(); i += 2) out.push_back(static_cast<std::uint8_t>(std::stoi(text.substr(i, 2), nullptr, 16)));
    return out;
}

using Log = std::vector<std::string>;

/// A client, and what it told.
struct Seen {
    Log log;
    Log packets;
    std::unique_ptr<RelayClient> client;

    Seen(const std::string& address, const std::string& token, std::uint32_t batch_ms) {
        RelayEvents events;
        events.on_packet = [this](const std::string& from, const std::uint8_t* data, std::size_t size) {
            packets.push_back(from + ":" + (size > 32 ? "long " + std::to_string(size) : hex(data, size)));
        };
        events.on_link = [this](const std::string& player) { log.push_back("+" + player); };
        events.on_unlink = [this](const std::string& player) { log.push_back("-" + player); };
        events.on_host = [this](const std::string& host, bool running) { log.push_back("host " + host + (running ? " up" : "")); };
        client = std::make_unique<RelayClient>(address, [token](const std::string& room) { return room.empty() ? room : token; }, std::move(events), batch_ms);
    }
    RelaySession& room() { return client->session(); }
    bool heard(const std::string& what) const { return std::find(log.begin(), log.end(), what) != log.end(); }
    bool send(const Bytes& packet) { return room().send(packet.data(), packet.size()); }
    bool send(const Bytes& packet, const std::string& to) { return room().send(packet.data(), packet.size(), to); }
    bool send_all(const Bytes& packet) { return room().send_all(packet.data(), packet.size()); }
};

static void until(const std::string& what, const std::vector<Seen*>& clients, const std::function<bool()>& done) {
    const auto give_up = std::chrono::steady_clock::now() + std::chrono::seconds(10);
    while (!done() && std::chrono::steady_clock::now() < give_up) {
        for (Seen* one : clients) if (one->client) one->client->poll();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    check(what, done());
}

static void vectors(const std::string& file) {
    std::ifstream in(file);
    std::stringstream text;
    text << in.rdbuf();
    Json json;
    check("the vectors are read", Json::parse(text.str(), json) && json.find("frames") && json.find("broken"));
    if (failed) return;
    for (const Json& vector : json.find("frames")->items) {
        std::vector<Bytes> packets;
        for (const Json& packet : vector.find("packets")->items) packets.push_back(unhex(packet.string));
        const Bytes frame = encode_relay_frame(static_cast<std::uint16_t>(vector.whole("to")), packets);
        check("a frame written", hex(frame.data(), frame.size()) == vector.text("frame"));
        RelayFrame read;
        check("a frame read", decode_relay_frame(frame.data(), frame.size(), read) && read.link == vector.whole("to") && read.packets.size() == packets.size());
        for (std::size_t i = 0; i < packets.size() && i < read.packets.size(); i++) {
            check("its packets", Bytes(read.packets[i].first, read.packets[i].first + read.packets[i].second) == packets[i]);
        }
    }
    for (const Json& broken : json.find("broken")->items) {
        const Bytes frame = unhex(broken.string);
        RelayFrame read;
        check("refuses " + broken.string, !decode_relay_frame(frame.data(), frame.size(), read));
    }
}

static void json() {
    Json state;
    Json patch;
    check("JSON", Json::parse(R"({"a":{"x":1,"y":[1,2,3,4]},"b":"q\"\u00e9\ud83d\ude00\n","c":true,"d":-1.5e2,"e":null})", state));
    check("a string", state.text("b") == "q\"\xc3\xa9\xf0\x9f\x98\x80\n");
    check("a patch", Json::parse(R"({"a":{"x":[2],"y":[{"1":[9]},3],"z":[{"n":[]}]},"c":0,"f":{"g":[1]}})", patch) && state.apply(patch));
    const Json* a = state.find("a");
    check("a changed value", a && a->whole("x") == 2 && a->find("z") && a->find("z")->find("n"));
    check("a changed array", a && a->find("y")->items.size() == 3 && a->find("y")->items[1].number == 9 && a->find("y")->items[2].number == 3);
    check("a removed key, and a new one", !state.find("c") && state.find("f") && state.find("f")->whole("g") == 1);
    check("a quoted string", Json::parse(Json::quote("a\"b\\c\n\x01"), patch) && patch.string == "a\"b\\c\n\x01");
    for (const char* wrong : {"", "{", "[1,]", "{\"a\"}", "tru", "1 2", "\"a", "-"}) check(std::string("refuses ") + wrong, !Json::parse(wrong, patch));
}

static void addresses() {
    check("an address", relay_address("wss://x.example/worlds/w1", "abc") == "wss://x.example/worlds/w1?v=5&token=abc");
    check("one with a query", relay_address("wss://x.example/worlds/w1?a=b") == "wss://x.example/worlds/w1?a=b&v=5");
    check("the room's id", room_id("wss://x.example/worlds/w1?a=/b") == "w1");
    check("another room", moved_room("wss://x.example/worlds/w1?a=/b", "w2") == "wss://x.example/worlds/w2?a=/b");
}

/// What only a room that misbehaves would do.
static void session() {
    Log sent;
    Log told;
    int drops = 0;
    RelayEvents events;
    events.on_link = [&](const std::string& player) { told.push_back("+" + player); };
    events.on_unlink = [&](const std::string& player) { told.push_back("-" + player); };
    RelaySession room(events, {[&](const std::string& text) { sent.push_back(text); }, [&](const std::uint8_t* data, std::size_t size) { sent.push_back(hex(data, size)); },
                               [&] { drops++; }},
                      10);
    const std::string welcome =
        R"({"t":"welcome","v":5,"you":"a","seq":4,"players":[],"state":{"relay":1,"host":"b","running":false,"hostUntil":null,"links":{"a":1,"b":2,"c":3},"maxPacket":100,"save":null}})";
    room.update(1000);
    room.opened();
    room.received_text(welcome);
    const Bytes one = {1};
    room.send(one.data(), 1, "b");
    room.send(one.data(), 1, "c");
    room.received_text(R"({"t":"patch","seq":5,"tick":0,"from":4,"p":{"links":{"b":0}}})");
    check("a line that went", told == Log({"+b", "+c", "-b"}));
    room.update(1010);
    check("only what is for the others goes out", sent == Log({"a100030001"}));
    std::string answer;
    room.claim_host([&](const std::string& reason) { answer = reason; });
    room.update(26'000);
    check("a ping", sent.back() == "ping");
    room.update(51'000);
    check("a connection that is dead is dropped", drops == 1);
    check("tried again, soon", room.closed(1006, "").again);
    check("what was asked is answered", answer == "disconnected");
    room.opened();
    room.received_text(welcome);
    room.received_text(R"({"t":"patch","seq":9,"tick":0,"from":8,"p":{}})");
    check("a patch of another view is not applied", drops == 2);
    check("moved elsewhere", room.closed(4004, "next").room == "next");
    check("not after being turned away", !room.closed(403, "").again && room.closed(503, "").again);
    check("not after a room that is full", !room.closed(4001, "room_full").again);
}

static void packets(const std::string& world) {
    Seen host(world, "&player=host", 0);
    until("the first is the host", {&host}, [&] { return host.room().hosting(); });
    Seen ana(world, "&player=ana", 0);
    until("a line at both ends", {&host, &ana}, [&] { return host.heard("+ana") && ana.heard("+host"); });
    check("sends to the host", ana.send({1, 2, 3}));
    until("the host hears it", {&host, &ana}, [&] { return host.packets == Log({"ana:010203"}); });
    check("sends to a player", host.send(Bytes(), "ana"));
    check("sends to everyone", host.send_all({4}));
    host.send(Bytes(90'000), "ana");
    until("in order, the long one too", {&host, &ana}, [&] { return ana.packets == Log({"host:", "host:04", "host:long 90000"}); });
    check("not to a stranger", !host.send({1}, "nobody"));
    check("not to oneself", !host.send({1}));
    check("not what is too long", !ana.send(Bytes(100'001)));
    for (int i = 0; i < 500; i++) ana.send({static_cast<std::uint8_t>(i), static_cast<std::uint8_t>(i >> 8)});
    until("many at once", {&host, &ana}, [&] { return host.packets.size() == 501; });
    check("the last of many", host.packets.back() == "ana:f301");
    check("nothing left waiting", ana.client->queued_bytes() == 0);
    check("players", ana.room().players().size() == 2 && ana.room().players()[0].id == "host");
    ana.client.reset();
    until("the host hears of a drop", {&host}, [&] { return host.heard("-ana"); });
}

/// The game stands still for longer than a ping may take, with the answer waiting.
static void pauses() {
    // As poll() does it, with a clock of the test's.
    int drops = 0;
    Log sent;
    RelaySession room({}, {[&](const std::string& text) { sent.push_back(text); }, [](const std::uint8_t*, std::size_t) {}, [&] { drops++; }});
    room.update(0);
    room.opened();
    room.update(25'000);
    room.received_text("pong");
    room.update(80'000);
    check("a pause is not a dead connection", drops == 0 && sent == Log({"ping", "ping"}));

    Seen gone("ws://no-such-server.invalid/worlds/x", "", 0);
    const auto start = std::chrono::steady_clock::now();
    gone.client->poll();
    check("looking a server up does not hold the game up", std::chrono::steady_clock::now() - start < std::chrono::milliseconds(100));
    until("and says when there is none", {&gone}, [&] { return !gone.client->close_reason().empty() && !gone.client->finished(); });
}

/// A game polls once per frame. That has to be enough for more than one packet.
static void pace(const std::string& world) {
    Seen host(world, "&player=host", 0);
    until("a host", {&host}, [&] { return host.room().hosting(); });
    Seen ana(world, "&player=ana", 0);
    until("a guest", {&host, &ana}, [&] { return ana.heard("+host") && host.heard("+ana"); });
    for (int i = 0; i < 300; i++) host.send(Bytes(2'000), "ana");
    int frames = 0;
    for (; frames < 200 && ana.packets.size() < 300; frames++) {
        host.client->poll();
        ana.client->poll();
        std::this_thread::sleep_for(std::chrono::milliseconds(16));
    }
    check("300 packets in " + std::to_string(frames) + " frames", ana.packets.size() == 300 && frames < 60);
}

static void batches(const std::string& world) {
    Seen host(world, "&player=host", 15);
    until("a host", {&host}, [&] { return host.room().hosting(); });
    Seen ana(world, "&player=ana", 15);
    Seen ben(world, "&player=ben", 15);
    until("two lines", {&host, &ana, &ben}, [&] { return host.heard("+ana") && host.heard("+ben") && ana.heard("+host") && ben.heard("+host"); });
    host.send({1}, "ana");
    host.send({2}, "ana");
    host.send({9}, "ben");
    host.send_all({3});
    host.send({4}, "ana");
    until("batched packets in order", {&host, &ana, &ben}, [&] { return ana.packets == Log({"host:01", "host:02", "host:03", "host:04"}); });
    check("and to the other", ben.packets == Log({"host:09", "host:03"}));
}

static void role(const std::string& world) {
    Seen host(world, "&player=host", 0);
    until("a host", {&host}, [&] { return host.room().hosting(); });
    Seen ana(world, "&player=ana", 0);
    until("a guest", {&host, &ana}, [&] { return ana.heard("+host"); });
    std::string answer = "none";
    const auto keep = [&](const std::string& reason) { answer = reason; };
    host.room().set_running(true, keep);
    until("the game is up", {&host, &ana}, [&] { return ana.room().running() && answer.empty(); });
    ana.room().set_running(false, keep);
    until("only the host says so", {&host, &ana}, [&] { return answer == "not_host"; });
    ana.room().claim_host(keep);
    until("the role is taken", {&host, &ana}, [&] { return answer == "host_taken"; });
    host.room().give_host("ana", keep);
    until("handed over", {&host, &ana}, [&] { return answer.empty() && ana.room().hosting() && !ana.room().running(); });
    ana.room().leave();
    until("passed on when they leave", {&host, &ana}, [&] { return host.room().hosting(); });
    until("who left is out", {&host, &ana}, [&] { return ana.client->finished() && ana.client->close_code() == 4003; });
    ana.room().claim_host(keep);
    check("nothing to ask then", answer == "not_connected");
}

static void endings(const std::string& server, const std::string& world) {
    Seen first(world, "&player=ana", 0);
    until("in", {&first}, [&] { return first.room().connected(); });
    Seen second(world, "&player=ana", 0);
    until("replaced by a newer one", {&first, &second}, [&] { return first.client->finished() && first.client->close_code() == 4000; });
    Seen stranger(world, "", 0);
    until("turned away", {&stranger}, [&] { return stranger.client->finished() && stranger.client->close_code() == 401; });
    Seen elsewhere(server + "/ticks/cpp", "&player=ana", 0);
    until("not a relay room", {&elsewhere}, [&] { return elsewhere.client->finished(); });

    // Too many frames at once: the room ends the connection, and the client comes back.
    Seen fast(server + "/strict" + world.substr(world.rfind('/')), "&player=ana", 0);
    until("in a strict room", {&fast}, [&] { return fast.room().hosting(); });
    fast.log.clear();
    for (int i = 0; i < 200; i++) fast.send_all({1});
    until("back after a flood", {&fast}, [&] { return fast.log == Log({"host ", "host ana"}); });
    check("and it says why", fast.client->close_code() == 4101 && fast.client->close_reason() == "too_fast");
}

int main(int argc, char** argv) {
    lws_set_log_level(LLL_ERR, nullptr);
    vectors(argc > 1 ? argv[1] : "test/vectors/relay.json");
    json();
    addresses();
    session();
    pauses();
    if (const char* server = std::getenv("TICKFLARE_TEST_URL")) {
        const std::string url = server;
        const std::string world =
            url + "/worlds/cpp-" + std::to_string(std::chrono::system_clock::now().time_since_epoch() / std::chrono::milliseconds(1));
        packets(world + "-a");
        batches(world + "-b");
        pace(world + "-e");
        role(world + "-c");
        endings(url, world + "-d");
    }
    std::cout << checks << " checks, " << failed << " failed\n";
    return failed == 0 ? 0 : 1;
}
