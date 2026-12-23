from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Environment-driven configuration. All vars use the MIRABOOK_ prefix."""

    model_config = SettingsConfigDict(
        env_prefix="MIRABOOK_", env_file=".env", extra="ignore"
    )

    provider: str = "ollama"  # ollama | anthropic | openai
    source_lang: str = "Spanish"
    target_lang: str = "English"

    data_dir: str = "./data"

    # Text-to-speech (audiobook mode) — any Piper voice name; es_ES = Castilian
    tts_voice: str = "es_ES-carlfm-medium"

    # Ollama
    ollama_host: str = "http://localhost:11434"
    ollama_model: str = "translategemma:4b"
    ollama_concurrency: int = 4  # parallel block translations (raise on big GPUs)
    ollama_timeout: int = 180  # per-request timeout, seconds

    # Production / internet serving
    static_dir: str | None = None  # if set, the backend also serves the built SPA
    basic_auth: str | None = None  # "user:pass" → require HTTP Basic on every route

    # Anthropic (only used when provider == "anthropic")
    anthropic_api_key: str | None = None
    anthropic_model: str = "claude-opus-5"

    # OpenAI (only used when provider == "openai")
    openai_api_key: str | None = None
    openai_model: str = "gpt-5.6-terra"


@lru_cache
def get_settings() -> Settings:
    return Settings()
