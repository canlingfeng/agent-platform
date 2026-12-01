"""余弦相似度纯函数单测（离线，不联网、不依赖 API 余额）。

cosine() 原先是 scripts/check_embedding.py 里的内联函数，随请求代码绑在一起，
想测它必须先联网花余额。抽成独立函数后即可离线覆盖边界：
零向量除零、正交、反向、相同向量。

（探活脚本本体在 scripts/check_embedding.py，人工执行。）
"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from scripts.check_embedding import cosine  # noqa: E402


def test_identical_vectors():
    """相同向量夹角 0 度，余弦相似度 = 1。"""
    assert cosine([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]) == 1.0


def test_orthogonal_vectors():
    """正交向量（点积为 0），余弦相似度 = 0。"""
    assert cosine([1.0, 0.0], [0.0, 1.0]) == 0.0


def test_opposite_vectors():
    """方向相反，余弦相似度 = -1。"""
    assert cosine([1.0, 0.0], [-1.0, 0.0]) == -1.0


def test_zero_vector_returns_zero():
    """零向量没有方向（模长 0），函数必须返回 0 而不是抛 ZeroDivisionError。"""
    assert cosine([0.0, 0.0, 0.0], [1.0, 2.0, 3.0]) == 0.0
    assert cosine([1.0, 2.0, 3.0], [0.0, 0.0, 0.0]) == 0.0


def test_scale_invariant():
    """缩放不改变夹角：v 与 2v 的余弦相似度仍为 1（抗量纲/数值尺度差异）。"""
    assert math.isclose(cosine([1.0, 2.0], [2.0, 4.0]), 1.0, rel_tol=1e-12)


def test_symmetry():
    """对称性：cos(a,b) == cos(b,a)。"""
    a, b = [1.0, 2.0, 3.0], [4.0, 5.0, 6.0]
    assert math.isclose(cosine(a, b), cosine(b, a), rel_tol=1e-12)
