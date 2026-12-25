---
name: multi-stage-dockerfile
description: "Use when writing or improving a Dockerfile or Containerfile, to produce a multi-stage build with a small, non-root, reproducible runtime image. Works for any language or framework."
license: MIT
---

# Multi-Stage Dockerfiles

> Imported into Crumb from [github/awesome-copilot](https://github.com/github/awesome-copilot/tree/72b50b3a8e3730d0d4f715cb8202740894414f74/skills/multi-stage-dockerfile) (`skills/multi-stage-dockerfile`, commit `72b50b3a8e3730d0d4f715cb8202740894414f74`).
> Copyright GitHub, Inc. Licensed under MIT (https://opensource.org/license/mit); the full text is in `LICENSE` next to this file.
> Modified for Crumb: see "Changes for Crumb" at the end.

Help the user create efficient multi-stage Dockerfiles that follow best practices, resulting in smaller, more secure container images.

Building images and scanning them can be slow and download base images, so ask before running `docker build`, `podman build` or an image scanner.

## Multi-Stage Structure

- Use a builder stage for compilation, dependency installation, and other build-time operations
- Use a separate runtime stage that only includes what's needed to run the application
- Copy only the necessary artifacts from the builder stage to the runtime stage
- Use meaningful stage names with the `AS` keyword (e.g., `FROM node:18 AS builder`)
- Place stages in logical order: dependencies → build → test → runtime

## Base Images

- Start with official, minimal base images when possible
- Specify exact version tags to ensure reproducible builds (e.g., `python:3.11-slim` not just `python`)
- Consider distroless images for runtime stages where appropriate
- Use Alpine-based images for smaller footprints when compatible with your application
- Ensure the runtime image has the minimal necessary dependencies

## Layer Optimization

- Organize commands to maximize layer caching
- Place commands that change frequently (like code changes) after commands that change less frequently (like dependency installation)
- Use `.dockerignore` to prevent unnecessary files from being included in the build context
- Combine related RUN commands with `&&` to reduce layer count
- Consider using COPY --chown to set permissions in one step

## Security Practices

- Avoid running containers as root - use `USER` instruction to specify a non-root user
- Remove build tools and unnecessary packages from the final image
- Scan the final image for vulnerabilities
- Set restrictive file permissions
- Use multi-stage builds to avoid including build secrets in the final image
- Pass build-time secrets with `RUN --mount=type=secret`, never through `ARG` or `ENV`, which persist in the image

## Performance Considerations

- Use build arguments for configuration that might change between environments
- Leverage build cache efficiently by ordering layers from least to most frequently changing
- Consider parallelization in build steps when possible
- Set appropriate environment variables like NODE_ENV=production to optimize runtime behavior
- Use appropriate healthchecks for the application type with the HEALTHCHECK instruction

## Changes for Crumb

This file was modified from the upstream version on 2026-12-23:

- Rewrote the front matter to Crumb's skill format (`name`, `description`, `license`).
- Added a title and rewrote the Copilot-style "help me" opening as an instruction to the agent.
- Added: ask before building or scanning images, and pass build secrets with `RUN --mount=type=secret`.
