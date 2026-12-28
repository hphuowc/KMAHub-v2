"""
KMA Hub — Central Settings (Hardened Fail-Fast Security Config)
File: backend/app/core/config.py
"""

from typing import List, Literal, Optional
from urllib.parse import quote_plus
from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import Field, field_validator, model_validator

_DISALLOWED_JWT_SECRETS = {
    "",
    "kma_hub_super_secret_jwt_key_2025_actvn_cyber_sec",
    "CHANGE_ME_GENERATE_AT_LEAST_32_CHARS_RANDOM_SECRET",
    "secret",
    "changeme",
}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_ENV: str = "development"
    APP_NAME: str = "KMA Hub API"
    APP_PORT: int = 8000
    API_PREFIX: str = "/api"

    # MySQL individual credentials
    DB_HOST: str = "localhost"
    DB_PORT: int = 3306
    DB_USER: str = "root"
    DB_PASSWORD: str = ""
    DB_NAME: str = "kma_hub"

    # Raw database URL (optional fallback)
    DATABASE_URL: str = Field(
        default="",
        alias="DATABASE_URL",
    )

    def get_database_url(self) -> str:
        """
        Returns explicitly configured DATABASE_URL first; otherwise dynamically
        constructs the MySQL URL with proper URL-encoding for password characters.
        """
        if self.DATABASE_URL and self.DATABASE_URL.strip():
            return self.DATABASE_URL.strip()
        if self.DB_PASSWORD:
            encoded_pwd = quote_plus(self.DB_PASSWORD)
            return f"mysql+pymysql://{self.DB_USER}:{encoded_pwd}@{self.DB_HOST}:{self.DB_PORT}/{self.DB_NAME}?charset=utf8mb4"
        return f"mysql+pymysql://{self.DB_USER}@{self.DB_HOST}:{self.DB_PORT}/{self.DB_NAME}?charset=utf8mb4"

    # JWT & HttpOnly Refresh Cookie Config (SEC-01: Mandatory strong secret from environment)
    JWT_SECRET: str = Field(..., min_length=32)
    # Optional dedicated >=32-char secret for AES-256-GCM encryption of initial one-time passwords (falls back to JWT_SECRET)
    INITIAL_PASSWORD_ENC_KEY: Optional[str] = Field(default=None)
    JWT_ALGORITHM: Literal["HS256", "HS384", "HS512"] = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 30
    REFRESH_TOKEN_EXPIRE_DAYS: int = 7
    REFRESH_SESSION_EXPIRE_HOURS: int = 12
    REFRESH_COOKIE_NAME: str = "kma_refresh_token"
    COOKIE_DOMAIN: Optional[str] = None

    # Face AI & GPS Defaults (overridden at runtime by MySQL system_configs)
    FACE_MATCH_MIN_PERCENT: float = 55.0
    DEFAULT_GPS_RADIUS_METERS: float = 50.0
    # Real ONNX Face AI + Anti-Spoofing + Kiosk QR settings (ATT-DEC-01..05)
    ALLOW_DEMO_FACE_AUTO_PASS: bool = False
    BLOCK_DESKTOP_ATTENDANCE: bool = False
    KIOSK_QR_STEP_SECONDS: int = 7
    KIOSK_CAMPUS_GPS_RADIUS_METERS: float = 150.0
    SESSION_NONCE_TTL_SECONDS: int = 45
    FACE_AI_MAX_CONCURRENCY: int = 4

    # Time Windows (in minutes / hours)
    CHECKIN_BEFORE_START_MIN: int = 30
    CHECKIN_AFTER_START_MIN: int = 30
    CHECKOUT_BEFORE_END_MIN: int = 30
    CHECKOUT_AFTER_END_MIN: int = 30
    MAKEUP_AFTER_END_HOURS: int = 24

    # Explicit CORS Origins (SEC-04: Wildcard "*" is strictly prohibited with allow_credentials=True)
    CORS_ORIGINS: List[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ]
    # SEC-AUD-01: Reverse proxy IPs/CIDRs trusted to supply X-Forwarded-For (empty = never trust XFF)
    TRUSTED_PROXY_IPS: List[str] = []
    # Trust CF-Connecting-IP header when request peer IP is in TRUSTED_PROXY_IPS
    TRUST_CF_CONNECTING_IP: bool = False

    @field_validator("TRUSTED_PROXY_IPS", "CORS_ORIGINS", mode="before")
    @classmethod
    def parse_list_or_csv(cls, value):
        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return []
            if raw.startswith("["):
                import json
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, list):
                        return parsed
                except ValueError:
                    pass
            return [item.strip() for item in raw.split(",") if item.strip()]
        return value

    @field_validator("TRUSTED_PROXY_IPS")
    @classmethod
    def validate_trusted_proxy_ips(cls, ips: List[str]) -> List[str]:
        return [ip.strip() for ip in (ips or []) if isinstance(ip, str) and ip.strip()]

    @field_validator("INITIAL_PASSWORD_ENC_KEY", mode="before")
    @classmethod
    def validate_initial_password_enc_key(cls, value):
        if value is None:
            return None
        cleaned = str(value).strip()
        if not cleaned:
            return None
        if len(cleaned) < 32:
            raise ValueError(
                "INITIAL_PASSWORD_ENC_KEY nếu được cấu hình phải có độ dài tối thiểu 32 ký tự."
            )
        return cleaned

    @field_validator("JWT_SECRET")
    @classmethod
    def validate_jwt_secret(cls, value: str) -> str:
        cleaned = (value or "").strip()
        if cleaned in _DISALLOWED_JWT_SECRETS or len(cleaned) < 32:
            raise ValueError(
                "JWT_SECRET không hợp lệ hoặc đang dùng khóa mặc định công khai. "
                "Vui lòng sinh chuỗi ngẫu nhiên tối thiểu 32 ký tự trong backend/.env."
            )
        return cleaned

    @field_validator("CORS_ORIGINS")
    @classmethod
    def validate_cors_origins(cls, origins: List[str]) -> List[str]:
        cleaned = [o.strip() for o in (origins or []) if isinstance(o, str) and o.strip()]
        if any(o == "*" for o in cleaned):
            raise ValueError(
                "CORS_ORIGINS không được chứa wildcard '*' khi allow_credentials=True."
            )
        return cleaned or [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:4173",
            "http://127.0.0.1:4173",
        ]


    @field_validator("COOKIE_DOMAIN", mode="before")
    @classmethod
    def normalize_cookie_domain(cls, value):
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @model_validator(mode="after")
    def validate_production_safety(self) -> "Settings":
        if (self.APP_ENV or "").strip().lower() == "production" and bool(self.ALLOW_DEMO_FACE_AUTO_PASS):
            raise ValueError(
                "ALLOW_DEMO_FACE_AUTO_PASS không được phép bật (True) trong môi trường production."
            )
        return self


settings = Settings()
