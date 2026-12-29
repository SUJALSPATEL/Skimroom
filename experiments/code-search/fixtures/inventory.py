"""Stock reservations for a made-up warehouse service."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Iterable, Protocol

logger = logging.getLogger(__name__)

RESERVATION_TTL = timedelta(minutes=15)
MAX_LINES_PER_ORDER = 200


class OutOfStock(Exception):
    """Raised when an order asks for more units than are available."""

    def __init__(self, sku: str, wanted: int, available: int) -> None:
        super().__init__(f"{sku}: wanted {wanted}, available {available}")
        self.sku = sku
        self.wanted = wanted
        self.available = available


@dataclass(frozen=True)
class Line:
    sku: str
    quantity: int


@dataclass
class Reservation:
    order_id: str
    lines: list[Line]
    expires_at: datetime
    released: bool = False


class Clock(Protocol):
    def now(self) -> datetime: ...


@dataclass
class Inventory:
    clock: Clock
    stock: dict[str, int] = field(default_factory=dict)
    reservations: dict[str, Reservation] = field(default_factory=dict)

    def available(self, sku: str) -> int:
        held = 0
        now = self.clock.now()
        for reservation in self.reservations.values():
            if reservation.released or reservation.expires_at <= now:
                continue
            for line in reservation.lines:
                if line.sku == sku:
                    held += line.quantity
        return self.stock.get(sku, 0) - held

    def reserve(
        self,
        order_id: str,
        lines: Iterable[Line],
        ttl: timedelta = RESERVATION_TTL,
    ) -> Reservation:
        wanted: dict[str, int] = {}
        for line in lines:
            if line.quantity <= 0:
                raise ValueError(f"quantity must be positive for {line.sku}")
            wanted[line.sku] = wanted.get(line.sku, 0) + line.quantity
        if not wanted:
            raise ValueError("an order needs at least one line")
        if len(wanted) > MAX_LINES_PER_ORDER:
            raise ValueError(f"more than {MAX_LINES_PER_ORDER} lines")

        existing = self.reservations.get(order_id)
        if existing is not None and not existing.released:
            logger.info("order %s already has a reservation", order_id)
            return existing

        for sku, quantity in wanted.items():
            available = self.available(sku)
            if quantity > available:
                raise OutOfStock(sku, quantity, available)

        reservation = Reservation(
            order_id=order_id,
            lines=[Line(sku, quantity) for sku, quantity in wanted.items()],
            expires_at=self.clock.now() + ttl,
        )
        self.reservations[order_id] = reservation
        logger.info("reserved %d skus for %s", len(wanted), order_id)
        return reservation

    def commit(self, order_id: str) -> None:
        reservation = self.reservations.get(order_id)
        if reservation is None:
            raise KeyError(order_id)
        if reservation.released:
            raise RuntimeError(f"reservation {order_id} was released")
        if reservation.expires_at <= self.clock.now():
            raise RuntimeError(f"reservation {order_id} has expired")
        for line in reservation.lines:
            self.stock[line.sku] -= line.quantity
            if self.stock[line.sku] < 0:
                logger.error("negative stock for %s", line.sku)
        reservation.released = True

    def release(self, order_id: str) -> bool:
        reservation = self.reservations.get(order_id)
        if reservation is None or reservation.released:
            return False
        reservation.released = True
        logger.info("released %s", order_id)
        return True

    def purge_expired(self) -> int:
        now = self.clock.now()
        expired = [
            order_id
            for order_id, reservation in self.reservations.items()
            if reservation.expires_at <= now
        ]
        for order_id in expired:
            del self.reservations[order_id]
        return len(expired)


class SystemClock:
    def now(self) -> datetime:
        return datetime.now(timezone.utc)
