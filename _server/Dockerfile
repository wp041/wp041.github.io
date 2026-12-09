FROM python:3.12-slim
RUN pip install --no-cache-dir websockets==15.0.1
WORKDIR /app
COPY server.py .
ENV PYTHONUNBUFFERED=1
CMD ["python", "server.py"]
