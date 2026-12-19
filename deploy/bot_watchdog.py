"""Independent systemd timer. No Telegram credentials in logs, state or argv."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import time

UNIT = "twilingcrypts-bot.service"
STATE = Path("/run/twilingcrypts-watchdog/state.json")


def systemctl(*args):
    return subprocess.check_output(
        ["/usr/bin/systemctl", *args, UNIT], env={"LC_ALL": "C"},
        text=True, timeout=5,
    ).strip()


def instance():
    props = systemctl("show", "-p", "ActiveState", "-p", "InvocationID")
    values = dict(line.split("=", 1) for line in props.splitlines())
    return values.get("InvocationID") if values.get("ActiveState") == "active" else None


def probe():
    conn = http.client.HTTPConnection("127.0.0.1", 3030, timeout=3)
    try:
        conn.request("GET", "/api/health")
        response = conn.getresponse()
        if response.status != 200:
            return "http"
        data = json.loads(response.read(65536))
        # Older releases do not advertise a stall and remain safe on rollback.
        if data["updates"].get("telegramQueueStalled") is True:
            return "queue"
        return None
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError):
        return "http"
    finally:
        conn.close()


def notify(text):
    owner = os.environ.get("TELEGRAM_ADMIN_USER_ID", "").strip()
    token = os.environ.get("TELEGRAM_API_TOKEN", "")
    if not (token and owner.isascii() and owner.isdigit() and
            0 < len(owner) <= 16 and 0 < int(owner) < 2**53):
        return False
    conn = http.client.HTTPSConnection("api.telegram.org", timeout=6)
    try:
        payload = json.dumps({"chat_id": int(owner), "text": text})
        conn.request("POST", "/bot" + token + "/sendMessage", payload,
                     {"Content-Type": "application/json"})
        response = conn.getresponse()
        return response.status == 200 and json.loads(response.read(65536)).get("ok") is True
    except Exception:
        # HTTP exceptions may contain a request URL with the token.
        return False
    finally:
        conn.close()


def save(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state), encoding="utf-8")
    tmp.replace(STATE)


def monitor(state, now):
    current = instance()
    reason = probe() if current else None
    if not reason:
        state.pop("failure", None)
        return
    failure = state.get("failure", {})
    if failure.get("id") != current or failure.get("reason") != reason:
        state["failure"] = {"id": current, "reason": reason, "since": now}
        return
    elapsed = now - failure["since"]
    # Queue has already been stalled for 60s. HTTP failures get a full minute.
    if elapsed < (12 if reason == "queue" else 60):
        return
    attempts = [t for t in state.get("attempts", []) if now - t < 900]
    if attempts and now - attempts[-1] < 180:
        return
    if len(attempts) >= 2:
        if not failure.get("warned"):
            failure["warned"] = True
            alert(state, "Зависание повторилось. Лимит перезапусков исчерпан, проверьте сервер.")
        return
    if instance() != current or probe() != reason:
        state.pop("failure", None)
        return
    state["attempts"] = attempts + [now]
    state.pop("failure", None)
    save(state)
    cause = ("Очередь Telegram остановилась." if reason == "queue" else
             "Бот больше минуты не отвечает на локальные проверки.")
    try:
        systemctl("try-restart", "--no-block")
        action = "Запрошен автоматический перезапуск бота. Зависшие команды нужно повторить."
    except (OSError, subprocess.SubprocessError):
        action = "Не удалось подтвердить перезапуск. Проверьте сервер."
    alert(state, cause + " " + action)


def alert(state, message):
    text = "TwilingCrypts · " + time.strftime("%d.%m %H:%M UTC", time.gmtime()) + "\n" + message
    print(text, flush=True)
    state.setdefault("outbox", []).append({"text": text, "due": 0, "tries": 0})


def deliver(state, now):
    queue = state.get("outbox", [])
    if not queue or queue[0]["due"] > now:
        return
    item = queue[0]
    if notify(item["text"]):
        queue.pop(0)
        print("Owner notified")
    else:
        item["tries"] += 1
        if item["tries"] >= 6:
            queue.pop(0)
            print("Owner notification failed after 6 attempts")
        else:
            item["due"] = now + min(300, 15 * 2**item["tries"])
            print("Owner notification deferred")


def main():
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    before = json.dumps(state)
    now = time.monotonic()
    monitor(state, now)
    if json.dumps(state) != before:
        save(state)
    if state.get("outbox"):
        deliver(state, now)
        save(state)


if __name__ == "__main__":
    main()
