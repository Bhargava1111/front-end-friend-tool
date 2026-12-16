import logging
import os

logger = logging.getLogger(__name__)

ONLINE_PAYMENT_METHODS = ("upi", "card", "netbanking")


def gateway_config() -> dict:
    """Return the payment gateway that is actually configured at runtime.

    Online methods are advertised only when Razorpay credentials are present.
    Without them the storefront remains COD-only.
    """
    provider = os.getenv("PAYMENT_GATEWAY", "demo").strip().lower()
    key_id = os.getenv("RAZORPAY_KEY_ID", "").strip()
    key_secret = os.getenv("RAZORPAY_KEY_SECRET", "").strip()
    configured = provider == "razorpay" and bool(key_id and key_secret)

    return {
        "provider": "razorpay" if configured else "demo",
        "enabled_methods": ["cod", *ONLINE_PAYMENT_METHODS] if configured else ["cod"],
        "configured": configured,
    }


def create_payment_intent(order, method: str) -> dict:
    method = (method or "").strip().lower()
    if method not in ONLINE_PAYMENT_METHODS:
        raise ValueError("Online payment method is not supported.")

    config = gateway_config()
    if not config["configured"]:
        raise RuntimeError("Online payments are not configured. Please use cash on delivery.")

    key_id = os.getenv("RAZORPAY_KEY_ID", "").strip()
    key_secret = os.getenv("RAZORPAY_KEY_SECRET", "").strip()

    try:
        import razorpay
    except ImportError as exc:
        logger.exception("Razorpay SDK is not installed")
        raise RuntimeError("Online payments are not configured. Please use cash on delivery.") from exc

    try:
        client = razorpay.Client(auth=(key_id, key_secret))
        rz_order = client.order.create(
            {
                "amount": int(float(order.total) * 100),
                "currency": "INR",
                "receipt": order.order_number,
            }
        )
    except Exception as exc:
        logger.exception("Razorpay order create failed: %s", exc)
        raise RuntimeError("Payment gateway could not start the payment. Please try again.") from exc

    return {
        "gateway": "razorpay",
        "order_id": rz_order["id"],
        "amount": int(float(order.total) * 100),
        "currency": "INR",
        "key_id": key_id,
    }


def verify_payment(gateway: str, gateway_order_id: str, gateway_payment_id: str, signature: str = "") -> bool:
    # Demo payments must never be treated as real payments.
    if gateway != "razorpay":
        return False

    key_secret = os.getenv("RAZORPAY_KEY_SECRET", "").strip()
    if not key_secret or not gateway_order_id or not gateway_payment_id or not signature:
        return False

    try:
        import razorpay

        client = razorpay.Client(
            auth=(os.getenv("RAZORPAY_KEY_ID", "").strip(), key_secret)
        )
        client.utility.verify_payment_signature(
            {
                "razorpay_order_id": gateway_order_id,
                "razorpay_payment_id": gateway_payment_id,
                "razorpay_signature": signature,
            }
        )
        return True
    except Exception:
        return False
