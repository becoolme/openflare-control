# syntax=docker/dockerfile:1

FROM golang:1.22-bookworm AS build
ENV CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go build -trimpath -ldflags="-s -w" -o /out/app '.'

FROM debian:bookworm-slim AS runtime
ENV HOST=0.0.0.0
ENV PORT=8080
WORKDIR /app
COPY --from=build /out/app /app/app
USER 65532:65532
EXPOSE 8080
CMD ["sh", "-c", "exec /app/app"]
