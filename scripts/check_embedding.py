"""Embedding 链路探活脚本：文本 → 向量 → 余弦相似度。

这是**手动执行的探活脚本（liveness probe）**，不是 pytest 用例：
依赖外网 + 付费 API 余额，不适合放进自动化测试套件（会让 CI 不稳定，
失败时的 SystemExit 还会中断整轮 pytest 收集）。
需要自动化的部分请写进 tests/（如纯函数的余弦相似度单测）。

运行：
    & "D:\\ana\\python.exe" -X utf8 "D:\\shiyanshixiangmu\\test_file\\agent_demo\\scripts\\check_embedding.py"

跑通说明"向量化"这一层能用，下一步才和 Milvus 拼成 RAG。

配置来源统一走 core.models.resolve("embedding")，三层优先级：
环境变量 > config.json 的 models.embedding > CAPABILITY_DEFAULTS。
密钥只从环境变量读（SILICONFLOW_API_KEY），脚本里不出现任何模型名与地址。
"""
import os
import sys

import requests

# 让脚本能 import 项目内的 core.* 包（脚本在 scripts/ 下，项目根在上一级）
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from core.models import resolve  # noqa: E402


def cosine(a: list[float], b: list[float]) -> float:
    """余弦相似度 = 点积 / (模长a × 模长b)，取值 [-1, 1]，越大越相似。"""
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(x * x for x in b) ** 0.5
    if na == 0 or nb == 0:      # 零向量没有方向，防御除零
        return 0.0
    return dot / (na * nb)


def main() -> int:
    # 三条测试句：第 1、2 条语义接近，第 3 条无关（作对照组）
    sentences = [
        "今天天气很好，适合出门散步",
        "外面阳光明媚，适合外出走走",
        "MySQL 的主键设计要避免页分裂",
    ]

    spec = resolve("embedding")
    print(f"capability = {spec.capability}")
    print(f"provider   = {spec.provider}")
    print(f"base_url   = {spec.base_url}")
    print(f"model      = {spec.model}")
    print(f"api_key    = {'已配置' if spec.api_key else '缺失'}")   # 密钥本身绝不打印

    if not spec.api_key:
        print("\n缺少密钥：请设置环境变量 SILICONFLOW_API_KEY 后重跑。")
        return 1

    try:
        resp = requests.post(
            spec.base_url + "/embeddings",
            headers={"Authorization": f"Bearer {spec.api_key}",
                     "Content-Type": "application/json"},
            json={"model": spec.model, "input": sentences,
                  "encoding_format": "float"},
            timeout=60,
        )
    except requests.RequestException as exc:
        # 断网 / DNS 失败 / 超时：给可读信息，不抛裸栈
        print(f"\n请求失败：{exc}")
        return 1

    print("\nHTTP 状态码:", resp.status_code)
    if resp.status_code != 200:
        print("出错，服务端返回:", resp.text[:500])
        if resp.status_code == 402:
            print("提示：402 = 账户余额不足，需到模型服务方充值。")
        return 1

    vecs = [item["embedding"] for item in resp.json()["data"]]
    print(f"拿到 {len(vecs)} 条向量，每条维度 = {len(vecs[0])}")

    print(f"句1 vs 句2（语义接近）: {cosine(vecs[0], vecs[1]):.4f}")
    print(f"句1 vs 句3（无关）    : {cosine(vecs[0], vecs[2]):.4f}")
    print(f"句2 vs 句3（无关）    : {cosine(vecs[1], vecs[2]):.4f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
