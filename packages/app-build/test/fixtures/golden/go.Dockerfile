# syntax=docker/dockerfile:1

FROM golang:1.22-bookworm@sha256:3d699e4d15d0f8f13c9195c0632a16702b8cbdece2955af1c23b37ae5d55a253 AS build
ENV CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go build -trimpath -ldflags="-s -w" -o /out/app '.'

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime
ENV HOST=0.0.0.0
ENV PORT=8080
WORKDIR /app
COPY --from=build /out/app /app/app
USER 65532:65532
EXPOSE 8080
CMD ["sh", "-c", "exec /app/app"]
