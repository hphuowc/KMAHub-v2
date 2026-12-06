"""
KMA Hub — Database Connection & Session Management
File: backend/app/core/database.py
"""

import os
import ssl
from sqlalchemy import create_engine
from sqlalchemy.orm import declarative_base, sessionmaker, Session
from .config import settings


def _build_connect_args() -> dict:
    if not settings.DB_SSL:
        return {}
    ca_raw = (settings.DB_SSL_CA or "").strip()
    if ca_raw:
        if "BEGIN CERTIFICATE" in ca_raw:
            ctx = ssl.create_default_context(cadata=ca_raw.replace("\\n", "\n"))
        elif os.path.isfile(ca_raw):
            ctx = ssl.create_default_context(cafile=ca_raw)
        else:
            ctx = ssl.create_default_context()
        return {"ssl": ctx}
    # Encrypted TLS channel for managed cloud MySQL (Aiven / TiDB) when custom CA file is not mounted
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return {"ssl": ctx}


# Engine configuration with connection pooling for MySQL (local or managed cloud TLS)
engine = create_engine(
    settings.get_database_url(),
    connect_args=_build_connect_args(),
    pool_pre_ping=True,
    pool_recycle=1800,
    pool_size=max(1, int(settings.DB_POOL_SIZE)),
    max_overflow=max(0, int(settings.DB_MAX_OVERFLOW)),
    echo=False,
)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    """FastAPI Dependency for database session management."""
    db: Session = SessionLocal()
    try:
        yield db
    finally:
        db.close()
