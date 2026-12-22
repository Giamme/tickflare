// A relay client over libwebsockets (4.x): the session of tickflare_relay.hpp with a connection
// under it. Call poll() from your game's loop: all happens there, and nothing in it waits. Only the
// server's name is looked up on a thread of its own, since that can take seconds.
#pragma once

#include <atomic>
#include <chrono>
#include <deque>
#include <functional>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <libwebsockets.h>
#ifdef _WIN32
#include <ws2tcpip.h>
#else
#include <netdb.h>
#include <sys/socket.h>
#endif

#include "tickflare_relay.hpp"

namespace tickflare {

class RelayClient {
public:
    /// Called before every connection, from poll(), for a join token that is good now. It is handed
    /// the id of the room, which is another one once the room has moved this player. May return an
    /// empty string.
    using Token = std::function<std::string(const std::string& room)>;

    /// Connects, and stays connected until it is destroyed. `room` is such as `wss://my-mod.example/worlds/w1`.
    RelayClient(std::string room, Token token, RelayEvents events, std::uint32_t batch_ms = 0)
        : room_(std::move(room)),
          token_(std::move(token)),
          session_(std::move(events),
                   {[this](const std::string& message) { queue(LWS_WRITE_TEXT, reinterpret_cast<const std::uint8_t*>(message.data()), message.size()); },
                    [this](const std::uint8_t* data, std::size_t size) { queue(LWS_WRITE_BINARY, data, size); },
                    [this] {
                        dropped_ = true;
                        if (socket_) lws_callback_on_writable(socket_);
                    }},
                   batch_ms) {
        static const lws_protocols protocols[] = {{"tickflare", &RelayClient::callback, 0, 65536, 0, nullptr, 0}, {nullptr, nullptr, 0, 0, 0, nullptr, 0}};
        lws_context_creation_info info = {};
        info.port = CONTEXT_PORT_NO_LISTEN;
        info.protocols = protocols;
        info.options = LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT;
        // How much is read at a time. The default is 4 KiB.
        info.pt_serv_buf_size = 65536;
        info.user = this;
        context_ = lws_create_context(&info);
    }
    ~RelayClient() {
        ending_ = true;
        if (context_) lws_context_destroy(context_);
    }
    RelayClient(const RelayClient&) = delete;
    RelayClient& operator=(const RelayClient&) = delete;

    /// Sends and receives what there is, without waiting. All events come from inside it.
    void poll() {
        if (!context_) return;
        if (!socket_ && !finished_ && clock() >= connect_at_) connect();
        // First what has arrived: after a long pause of the game, the answer to a ping is in there.
        service();
        session_.update(clock());
        if (!outbox_.empty()) service();
    }

    /// The room: send with it, and ask it who the host is.
    RelaySession& session() { return session_; }
    /// The room does not have this player any more, and the client has stopped trying. `close_code()` says why.
    bool finished() const { return finished_; }
    /// How the last connection ended: a close code of the room's, the HTTP status if the
    /// server refused it, or 1006 if it broke off or never stood.
    int close_code() const { return code_; }
    const std::string& close_reason() const { return reason_; }
    /// How many bytes wait to go out. If this grows, the connection is slower than the game: send less.
    std::size_t queued_bytes() const { return queued_; }

private:
    struct Message {
        lws_write_protocol kind;
        /// With room in front for what libwebsockets puts there.
        Bytes buffer;
    };

    /// How long one poll() may go on for, while there is something to do.
    static constexpr std::int64_t kPollMs = 5;

    static std::int64_t clock() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
    }

    /// libwebsockets reads or writes a little at a time. A game polls once per frame, so go on for
    /// as long as there is something, though not for the whole of a frame.
    void service() {
        const std::int64_t until = clock() + kPollMs;
        do {
            busy_ = false;
            // A negative timeout: it does what is ready and does not sleep.
            lws_service(context_, -1);
        } while (busy_ && clock() < until);
    }

    /// The addresses of a server, once they are known.
    struct Lookup {
        std::atomic<bool> done{false};
        std::vector<std::string> addresses;
    };

    static std::shared_ptr<Lookup> look_up(std::string host) {
        auto lookup = std::make_shared<Lookup>();
        // Not waited for if the client goes first: the thread has all it needs.
        std::thread([lookup, host = std::move(host)] {
            addrinfo hints = {};
            hints.ai_socktype = SOCK_STREAM;
            addrinfo* found = nullptr;
            if (getaddrinfo(host.c_str(), nullptr, &hints, &found) == 0) {
                for (const addrinfo* one = found; one; one = one->ai_next) {
                    char text[NI_MAXHOST];
                    if (getnameinfo(one->ai_addr, static_cast<socklen_t>(one->ai_addrlen), text, sizeof text, nullptr, 0, NI_NUMERICHOST) == 0) {
                        lookup->addresses.emplace_back(text);
                    }
                }
                freeaddrinfo(found);
            }
            lookup->done = true;
        }).detach();
        return lookup;
    }

    void queue(lws_write_protocol kind, const std::uint8_t* data, std::size_t size) {
        if (!socket_) return;
        Message message{kind, Bytes(LWS_PRE)};
        message.buffer.insert(message.buffer.end(), data, data + size);
        queued_ += size;
        outbox_.push_back(std::move(message));
        lws_callback_on_writable(socket_);
    }

    /// Looks the server up, and when that is done connects.
    void connect() {
        std::string address = room_;
        const char* scheme = nullptr;
        const char* host = nullptr;
        const char* path = nullptr;
        int port = 0;
        // Cuts the address up in place. The path comes without its first slash.
        if (lws_parse_uri(&address[0], &scheme, &host, &port, &path)) {
            finished_ = true;
            reason_ = "not an address";
            return;
        }
        if (!lookup_) lookup_ = look_up(host);
        if (!lookup_->done) return;
        const std::vector<std::string> servers = std::move(lookup_->addresses);
        lookup_.reset();
        if (servers.empty()) {
            closing_reason_ = "no such server, or no network";
            return ended();
        }
        // The next one each time it fails: a network may have only the older kind of address.
        const std::string& server = servers[failures_ % servers.size()];
        const std::string full = relay_address(std::string("/") + path, token_ ? token_(room_id(room_)) : std::string());
        const bool secure = std::string(scheme) == "wss" || std::string(scheme) == "https";
        lws_client_connect_info info = {};
        info.context = context_;
        info.address = server.c_str();
        info.host = host;
        info.origin = host;
        info.port = port;
        info.path = full.c_str();
        info.ssl_connection = secure ? LCCSCF_USE_SSL : 0;
        info.local_protocol_name = "tickflare";
        info.pwsi = &socket_;
        dropped_ = false;
        inbox_.clear();
        const unsigned before = failures_;
        // If it fails at once it may have said so already, through the callback.
        if (!lws_client_connect_via_info(&info) && failures_ == before) ended();
    }

    /// The connection is over, or never was.
    void ended() {
        socket_ = nullptr;
        failures_++;
        outbox_.clear();
        queued_ = 0;
        code_ = std::exchange(closing_, 1006);
        reason_ = std::exchange(closing_reason_, std::string());
        const RelayRetry retry = session_.closed(code_, reason_);
        if (!retry.again) {
            finished_ = true;
            return;
        }
        if (!retry.room.empty()) room_ = moved_room(room_, retry.room);
        connect_at_ = clock() + retry.delay_ms;
    }

    static int callback(lws* socket, lws_callback_reasons why, void*, void* in, std::size_t size) {
        auto* self = static_cast<RelayClient*>(lws_context_user(lws_get_context(socket)));
        return self && !self->ending_ ? self->on(socket, why, static_cast<const std::uint8_t*>(in), size) : 0;
    }

    int on(lws* socket, lws_callback_reasons why, const std::uint8_t* in, std::size_t size) {
        switch (why) {
            case LWS_CALLBACK_CLIENT_ESTABLISHED:
                failures_ = 0;
                session_.opened();
                return 0;
            case LWS_CALLBACK_CLIENT_RECEIVE:
                busy_ = true;
                inbox_.insert(inbox_.end(), in, in + size);
                if (lws_is_final_fragment(socket) && lws_remaining_packet_payload(socket) == 0) {
                    const Bytes message = std::move(inbox_);
                    inbox_.clear();
                    if (lws_frame_is_binary(socket)) session_.received_binary(message.data(), message.size());
                    else session_.received_text({reinterpret_cast<const char*>(message.data()), message.size()});
                }
                return 0;
            case LWS_CALLBACK_CLIENT_WRITEABLE: {
                if (dropped_) return -1;
                if (outbox_.empty()) return 0;
                Message message = std::move(outbox_.front());
                outbox_.pop_front();
                const std::size_t length = message.buffer.size() - LWS_PRE;
                queued_ -= length;
                if (lws_write(socket, message.buffer.data() + LWS_PRE, length, message.kind) < static_cast<int>(length)) return -1;
                busy_ = true;
                if (!outbox_.empty()) lws_callback_on_writable(socket);
                return 0;
            }
            case LWS_CALLBACK_WS_PEER_INITIATED_CLOSE:
                if (size >= 2) {
                    closing_ = in[0] << 8 | in[1];
                    closing_reason_.assign(reinterpret_cast<const char*>(in) + 2, size - 2);
                }
                return 0;
            case LWS_CALLBACK_CLIENT_CONNECTION_ERROR:
                if (const unsigned status = lws_http_client_http_response(socket); status >= 400) closing_ = static_cast<int>(status);
                if (in) closing_reason_.assign(reinterpret_cast<const char*>(in), size);
                ended();
                return 0;
            case LWS_CALLBACK_CLIENT_CLOSED:
                ended();
                return 0;
            default:
                return 0;
        }
    }

    std::string room_;
    Token token_;
    RelaySession session_;
    lws_context* context_ = nullptr;
    lws* socket_ = nullptr;
    std::deque<Message> outbox_;
    std::size_t queued_ = 0;
    Bytes inbox_;
    std::int64_t connect_at_ = 0;
    std::shared_ptr<Lookup> lookup_;
    unsigned failures_ = 0;
    int code_ = 1006;
    std::string reason_;
    /// The same, of the connection that is there now.
    int closing_ = 1006;
    std::string closing_reason_;
    bool dropped_ = false;
    bool busy_ = false;
    bool finished_ = false;
    bool ending_ = false;
};

}  // namespace tickflare
