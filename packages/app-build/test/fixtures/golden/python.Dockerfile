# syntax=docker/dockerfile:1

FROM python:3.11-slim@sha256:92367a2e4d19c31689d6260cb90e903ae39a5fa8ffceae7d825a4dbbf505d7cc AS build
ENV VIRTUAL_ENV=/opt/venv
RUN python -m venv "$VIRTUAL_ENV"
ENV PATH="$VIRTUAL_ENV/bin:$PATH"
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN pip install --no-cache-dir .

FROM python:3.11-slim@sha256:92367a2e4d19c31689d6260cb90e903ae39a5fa8ffceae7d825a4dbbf505d7cc AS runtime
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
ENV VIRTUAL_ENV=/opt/venv
ENV PATH="$VIRTUAL_ENV/bin:$PATH"
ENV HOME=/app
ENV PORT=8000
WORKDIR /app
COPY --from=build /opt/venv /opt/venv
COPY --chown=10001:10001 . /app
USER 10001:10001
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port $PORT"]
