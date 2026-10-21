import socketio

# Adding both transports to avoid "closed before establishment" errors.
sio = socketio.AsyncServer(
    async_mode="asgi",
    cors_allowed_origins="*",
    transports=["websocket", "polling"],
    # Generous timeouts: a busy free-tier CPU or a throttled background tab shouldn't look like a dead connection
    ping_interval=20,
    ping_timeout=60,
)
