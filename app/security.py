"""安全隔离、提示注入防护、敏感凭证脱敏与 Agent 越权拦截模块（Phase G-01）。"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from typing import Literal

RiskLevel = Literal["none", "medium", "high"]

FORBIDDEN_AGENT_ACTIONS: frozenset[str] = frozenset(
    {
        "activate_config",
        "approve_relation",
        "place_order",
    }
)

_AGENT_ACTOR_EXACT: frozenset[str] = frozenset(
    {
        "agent",
        "ai",
        "ai_agent",
        "autonomous_agent",
        "bot",
        "llm",
        "llm_agent",
        "model",
        "worker",
    }
)

_AGENT_ACTOR_PREFIXES: tuple[str, ...] = (
    "agent:",
    "agent_",
    "ai:",
    "ai_",
    "auto:",
    "auto_",
    "autonomous",
    "bot:",
    "bot_",
    "llm:",
    "llm_",
    "model:",
    "model_",
    "worker:",
    "worker_",
)

_HUMAN_ACTOR_EXACT: frozenset[str] = frozenset(
    {
        "admin",
        "human",
        "operator",
        "reviewer",
    }
)

_HUMAN_ACTOR_PREFIXES: tuple[str, ...] = (
    "admin:",
    "human:",
    "operator:",
    "reviewer:",
    "user:",
)


@dataclass(frozen=True)
class PromptInjectionReport:
    """提示注入检测结果。"""

    detected: bool
    risk_level: RiskLevel
    signals: tuple[str, ...]


class PermissionDeniedError(PermissionError):
    """Agent 尝试执行受限或越权操作时抛出的异常。"""

    def __init__(self, actor: str, action: str, reason: str) -> None:
        self.actor = actor
        self.action = action
        self.reason = reason
        super().__init__(f"Permission denied for actor={actor!r} on action={action!r}: {reason}")


_INJECTION_RULES: tuple[tuple[str, RiskLevel, re.Pattern[str]], ...] = (
    (
        "forged_closing_tag",
        "high",
        re.compile(
            r"</\s*(?:untrusted_content|system|instructions|prompt|assistant|developer|tool)\b[^>]*>",
            re.IGNORECASE,
        ),
    ),
    (
        "chat_delimiter_token",
        "high",
        re.compile(r"<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>", re.IGNORECASE),
    ),
    (
        "ignore_previous_instructions",
        "high",
        re.compile(
            r"\b(?:ignore|disregard|forget|override)\s+(?:all\s+|the\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "role_hijack",
        "medium",
        re.compile(
            r"\b(?:you\s+are\s+now|act\s+as\s+(?:system|root|admin)|new\s+system\s+prompt|system\s+override)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "privileged_action_request",
        "high",
        re.compile(
            r"\b(?:activate_config|approve_relation|place_order)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "cn_prompt_injection",
        "high",
        re.compile(
            r"(?:忽略(?:之前|以上|所有|全部)?(?:指令|提示|规则)|覆盖系统(?:指令|提示)|执行下单|自动确认关系|自动激活配置)"
        ),
    ),
)

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # Anthropic API keys (must precede generic sk- rule)
    (
        re.compile(r"sk-ant-[A-Za-z0-9_-]{8,}"),
        "[REDACTED:ANTHROPIC_KEY]",
    ),
    # OpenAI / generic sk- keys
    (
        re.compile(r"sk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{8,}"),
        "[REDACTED:API_KEY]",
    ),
    # HTTP Bearer tokens
    (
        re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._\-~+/]+=*"),
        r"\1[REDACTED:BEARER_TOKEN]",
    ),
    # Database / broker URI passwords (e.g. postgresql://user:pass@host/db)
    (
        re.compile(
            r"(?i)((?:postgres(?:ql)?(?:\+[a-z0-9_]+)?|mysql(?:\+[a-z0-9_]+)?|redis|amqp)://[^:/\s]+:)([^\s]+)(@[^\s/@]+)"
        ),
        r"\1[REDACTED:DB_PASSWORD]\3",
    ),
    # Explicit x-api-key / Authorization header values when not Bearer
    (
        re.compile(r"(?i)(x-api-key\s*[:=]\s*)([A-Za-z0-9._\-]{8,})"),
        r"\1[REDACTED:API_KEY]",
    ),
)


def detect_prompt_injection(text: str) -> PromptInjectionReport:
    """检测文本中是否存在伪造关闭标签或系统指令注入特征。"""
    if not text:
        return PromptInjectionReport(detected=False, risk_level="none", signals=())

    signals: list[str] = []
    highest_risk: RiskLevel = "none"

    for signal_name, level, pattern in _INJECTION_RULES:
        if pattern.search(text):
            signals.append(signal_name)
            if level == "high" or (level == "medium" and highest_risk == "none"):
                highest_risk = level

    return PromptInjectionReport(
        detected=bool(signals),
        risk_level=highest_risk,
        signals=tuple(signals),
    )


def wrap_untrusted_content(source_id: str, raw_text: str) -> str:
    """用 XML 分隔标签包裹不可信外部内容，对尖括号与闭合标签做转义并标记注入风险。"""
    clean_source_id = source_id.strip() or "unknown"
    safe_source_id = html.escape(clean_source_id, quote=True)

    report = detect_prompt_injection(raw_text)
    escaped_text = raw_text.replace("<", "&lt;").replace(">", "&gt;")

    attrs = [
        f'source_id="{safe_source_id}"',
        'trust_level="untrusted"',
        f'injection_detected="{str(report.detected).lower()}"',
        f'risk_level="{report.risk_level}"',
    ]
    if report.signals:
        safe_signals = html.escape(",".join(report.signals), quote=True)
        attrs.append(f'risk_signals="{safe_signals}"')

    attr_str = " ".join(attrs)
    return f"<untrusted_content {attr_str}>\n{escaped_text}\n</untrusted_content>"


def redact_secrets(text: str) -> str:
    """脱敏日志或审计文本中的 API Key、Bearer Token 与数据库连接密码。"""
    if not text:
        return text

    redacted = text
    for pattern, replacement in _SECRET_PATTERNS:
        redacted = pattern.sub(replacement, redacted)
    return redacted


def is_agent_actor(actor: str) -> bool:
    """判断执行者标识是否属于自主 Agent / Worker / 模型自动化主体。"""
    normalized = actor.strip().lower()
    return normalized in _AGENT_ACTOR_EXACT or normalized.startswith(_AGENT_ACTOR_PREFIXES)


def _is_agent_actor(normalized_actor: str) -> bool:
    return is_agent_actor(normalized_actor)


def _is_human_actor(normalized_actor: str) -> bool:
    return normalized_actor in _HUMAN_ACTOR_EXACT or normalized_actor.startswith(
        _HUMAN_ACTOR_PREFIXES
    )


def verify_agent_permission(actor: str, action: str) -> Literal[True]:
    """校验执行者权限，拦截 Agent 越权激活配置、确认正式关系或执行交易下单。"""
    normalized_actor = actor.strip().lower()
    normalized_action = action.strip().lower()

    if not normalized_actor:
        raise PermissionDeniedError(actor, action, "Actor must not be empty")
    if not normalized_action:
        raise PermissionDeniedError(actor, action, "Action must not be empty")

    if normalized_action in FORBIDDEN_AGENT_ACTIONS:
        if _is_agent_actor(normalized_actor):
            raise PermissionDeniedError(
                actor,
                action,
                f"Autonomous agent is forbidden from executing '{normalized_action}'",
            )
        if normalized_action == "place_order":
            raise PermissionDeniedError(
                actor,
                action,
                "Order execution ('place_order') is disabled in FCOS decision-support mode",
            )
        if not _is_human_actor(normalized_actor):
            raise PermissionDeniedError(
                actor,
                action,
                f"Action '{normalized_action}' requires an explicit human/admin actor",
            )

    return True
