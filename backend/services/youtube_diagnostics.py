"""Capture upstream YouTube authorization failures while building a Home response."""

import json
from contextvars import ContextVar

import httpx

youtube_rejections: ContextVar[list[dict] | None] = ContextVar("youtube_rejections", default=None)


async def log_youtube_rejection(response: httpx.Response) -> None:
    url = response.request.url
    if response.status_code not in (401, 403) or not (
        url.path.startswith("/youtube/v3/") and url.host in ("www.googleapis.com", "youtube.googleapis.com")
        or url.path.startswith("/youtubei/v1/") and url.host in (
            "www.youtube.com", "music.youtube.com", "youtubei.googleapis.com",
        )
    ):
        return
    try:
        await response.aread()
    except httpx.HTTPError:
        return
    text = response.text
    # Preserve the upstream response except for credentials echoed by the peer.
    authorization = response.request.headers.get("Authorization", "").partition(" ")[2]
    cookie = response.request.headers.get("Cookie", "")
    private_values = [authorization, cookie]
    private_values.extend(value for field in cookie.split(";")
                          if len(value := field.partition("=")[2].strip()) >= 12)
    for secret in private_values:
        if secret:
            text = text.replace(secret, "[redacted]")

    source = f"{url.host}{url.path}"
    for key in ("myRating", "mine"):
        if key in url.params:
            source += f"?{key}={url.params[key]}"
    if url.path.endswith("/browse"):
        try:
            browse_id = json.loads(response.request.content).get("browseId")
            if browse_id:
                source += f" browseId={browse_id}"
        except (ValueError, AttributeError, httpx.RequestNotRead):
            pass

    print(f"YouTube {source} status_code={response.status_code}\n{text}", flush=True)
    try:
        body = json.loads(text)
        error = body.get("error") or {}
        errors = error.get("errors") or [{}]
        reason = errors[0].get("reason") or error.get("status")
        message = error.get("message")
    except (ValueError, AttributeError, IndexError, TypeError):
        reason = message = None

    failures = youtube_rejections.get()
    if failures is not None:
        failures.append({
            "source": source, "status_code": response.status_code,
            "reason": reason, "message": message, "response_text": text,
        })


def summarize_youtube_rejections(failures: list[dict]) -> str:
    return "\n".join(dict.fromkeys(
        f"{failure['source']} HTTP {failure['status_code']}: "
        f"{failure['reason'] or 'upstream_error'} — {failure['message'] or ''}\n"
        f"{failure['response_text']}"
        for failure in failures
    ))
