import logging
from typing import Any

import httpx

log = logging.getLogger(__name__)


class TelegramError(RuntimeError):
    pass


class TelegramClient:
    def __init__(self, token: str) -> None:
        self.base = f"https://api.telegram.org/bot{token}"
        self.http = httpx.AsyncClient(timeout=30.0)

    async def call(self, method: str, **params: Any) -> Any:
        payload = {k: v for k, v in params.items() if v is not None}
        response = await self.http.post(f"{self.base}/{method}", json=payload)
        data = response.json()
        if not data.get("ok"):
            description = str(data.get("description") or response.status_code)
            if "message is not modified" in description:
                return None
            raise TelegramError(f"{method}: {description}")
        return data.get("result")

    async def send(self, chat_id: int, text: str, markup: dict | None = None) -> Any:
        return await self.call("sendMessage", chat_id=chat_id, text=text, parse_mode="HTML",
                               reply_markup=markup, link_preview_options={"is_disabled": True})

    async def edit(self, chat_id: int, message_id: int, text: str, markup: dict | None = None) -> Any:
        return await self.call("editMessageText", chat_id=chat_id, message_id=message_id, text=text,
                               parse_mode="HTML", reply_markup=markup, link_preview_options={"is_disabled": True})

    async def answer(self, callback_id: str, text: str | None = None, alert: bool = False) -> Any:
        try:
            return await self.call("answerCallbackQuery", callback_query_id=callback_id, text=text, show_alert=alert)
        except TelegramError:
            return None

    async def close(self) -> None:
        await self.http.aclose()
