FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=3000 \
    HOME=/home/forkscope \
    PATH=/home/forkscope/.foundry/bin:${PATH} \
    WORKER_ENABLED=0 \
    LAYER2_WORKER_ENABLED=0 \
    ALLOW_LIVE_MAINNET=0 \
    AUTO_INSTALL_ANVIL=0

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --home-dir /home/forkscope --shell /usr/sbin/nologin forkscope

WORKDIR /app
COPY artifacts/api-server/backend/requirements-runtime.txt ./requirements-runtime.txt
RUN pip install --no-cache-dir -r requirements-runtime.txt

USER forkscope
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN curl -sL https://foundry.paradigm.xyz | bash \
    && /home/forkscope/.foundry/bin/foundryup

USER root
COPY --chown=forkscope:forkscope artifacts/api-server/backend/server.py ./server.py
COPY --chown=forkscope:forkscope artifacts/api-server/backend/models.py ./models.py
COPY --chown=forkscope:forkscope artifacts/api-server/backend/flasharb ./flasharb
COPY --chown=forkscope:forkscope artifacts/api-server/backend/telegram_bot ./telegram_bot
RUN mkdir -p /app/flasharb/data && chown -R forkscope:forkscope /app

USER forkscope
EXPOSE 3000
CMD ["sh", "-c", "uvicorn server:app --app-dir /app --host 0.0.0.0 --port ${PORT:-3000}"]
