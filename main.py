import os
import uuid
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from google import genai

from langchain_community.document_loaders import PyPDFLoader
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_google_genai import GoogleGenerativeAIEmbeddings
from langchain_chroma import Chroma
from langchain_core.prompts import ChatPromptTemplate


# Load Environment Variables
load_dotenv()

API_KEY = os.getenv("GEMINI_API_KEY")

if not API_KEY:
    raise ValueError("GEMINI_API_KEY not found in .env file")


# Initialize Gemini Client
client = genai.Client(api_key=API_KEY)


# Project Paths
BASE_DIR = Path(__file__).resolve().parent

DEFAULT_PDF_PATH = BASE_DIR / "Artificial_Intelligence_10_Page_Document.pdf"

DB_PATH = BASE_DIR / "chroma_langchain_db"

UPLOAD_DIR = BASE_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

STATIC_DIR = BASE_DIR / "static"

MAX_UPLOAD_MB = 20


# Initialize FastAPI
app = FastAPI(
    title="Gemini RAG PDF Chatbot API",
    description="PDF Question Answering using Gemini, LangChain and ChromaDB",
    version="2.0"
)


# CORS (lets the frontend call the API even if opened via Live Server / file)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# Embeddings + text splitter (shared)
embeddings = GoogleGenerativeAIEmbeddings(
    model="models/gemini-embedding-001",
    google_api_key=API_KEY
)

text_splitter = RecursiveCharacterTextSplitter(
    chunk_size=1000,
    chunk_overlap=150
)


# Active document state (one document at a time)
state = {
    "name": None,       # file name shown in the UI
    "pages": 0,
    "chunks": 0,
    "store": None,      # Chroma vector store of the active document
    "is_upload": False,
    "upload_path": None
}


def load_and_split(pdf_path: Path):
    docs = PyPDFLoader(str(pdf_path)).load()
    texts = text_splitter.split_documents(docs)
    texts = [t for t in texts if t.page_content.strip()]
    return docs, texts


def add_in_batches(store, texts, batch_size=50):
    for i in range(0, len(texts), batch_size):
        store.add_documents(documents=texts[i:i + batch_size])


# Load the default PDF at startup (if it exists)
if DEFAULT_PDF_PATH.exists():
    default_docs, default_texts = load_and_split(DEFAULT_PDF_PATH)

    default_store = Chroma(
        collection_name="docs",
        embedding_function=embeddings,
        persist_directory=str(DB_PATH)
    )

    # Add documents only if collection is empty
    if default_store._collection.count() == 0:
        add_in_batches(default_store, default_texts)

    state.update(
        name=DEFAULT_PDF_PATH.name,
        pages=len(default_docs),
        chunks=len(default_texts),
        store=default_store,
        is_upload=False
    )


# RAG Prompt
rag_prompt = ChatPromptTemplate.from_template("""
You are a helpful AI assistant.

Answer the question using only the following context.

If the answer is not available in the context, say:
"I could not find this information in the document."

Context:
{context}

Question:
{question}

Answer:
""")


# Request Model
class QuestionRequest(BaseModel):

    question: str = Field(
        min_length=2,
        max_length=2000
    )


# Home Route
@app.get("/")
def home():

    return {
        "message": "Gemini RAG PDF Chatbot API is running!",
        "status": "success"
    }


# Document Information
@app.get("/document-info")
def document_info():

    store = state["store"]

    return {
        "pdf_name": state["name"],
        "total_pages": state["pages"],
        "total_chunks": state["chunks"],
        "vector_count": store._collection.count() if store else 0
    }


# Upload a new PDF (replaces the active document)
@app.post("/upload")
def upload_pdf(file: UploadFile = File(...)):

    original_name = Path(file.filename or "").name

    if not original_name.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    content = file.file.read()

    if not content:
        raise HTTPException(status_code=400, detail="The file is empty.")

    if len(content) > MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(
            status_code=400,
            detail=f"File is too large. Maximum size is {MAX_UPLOAD_MB} MB."
        )

    save_path = UPLOAD_DIR / f"{uuid.uuid4().hex}.pdf"
    save_path.write_bytes(content)

    try:
        docs, texts = load_and_split(save_path)
    except Exception:
        save_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=400,
            detail="Could not read this PDF. The file may be corrupted or password protected."
        )

    if not texts:
        save_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=400,
            detail="No text found in this PDF. Scanned (image-only) PDFs are not supported."
        )

    try:
        # New in-memory collection for this upload
        new_store = Chroma(
            collection_name=f"upload_{uuid.uuid4().hex[:12]}",
            embedding_function=embeddings
        )
        add_in_batches(new_store, texts)

    except Exception as e:
        save_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=500,
            detail=f"Could not process the document: {e}"
        )

    # Clean up the previous uploaded document (never the default one)
    if state["is_upload"]:
        try:
            state["store"].delete_collection()
        except Exception:
            pass

        if state["upload_path"]:
            Path(state["upload_path"]).unlink(missing_ok=True)

    state.update(
        name=original_name,
        pages=len(docs),
        chunks=len(texts),
        store=new_store,
        is_upload=True,
        upload_path=str(save_path)
    )

    return {
        "message": "Document uploaded and processed.",
        "pdf_name": original_name,
        "total_pages": len(docs),
        "total_chunks": len(texts)
    }


# RAG Question Answering API
@app.post("/ask")
def ask_question(request: QuestionRequest):

    store = state["store"]

    if store is None:
        raise HTTPException(
            status_code=400,
            detail="No document loaded. Upload a PDF first."
        )

    try:

        query = request.question

        # Similarity Search
        results = store.similarity_search(
            query,
            k=3
        )

        if not results:
            return {
                "question": query,
                "answer": "I could not find this information in the document."
            }

        # Extract Context
        context = "\n\n".join(
            doc.page_content for doc in results
        )

        # Create Prompt
        prompt = rag_prompt.invoke({
            "context": context,
            "question": query
        }).to_string()

        # Generate Gemini Response
        response = client.models.generate_content(
            model="gemini-3.1-flash-lite",
            contents=prompt
        )

        return {
            "question": query,
            "answer": response.text,
            "retrieved_documents": len(results)
        }

    except Exception as e:

        raise HTTPException(
            status_code=500,
            detail=str(e)
        )


# Health Check
@app.get("/health")
def health():

    return {
        "status": "healthy"
    }


# Frontend (open http://127.0.0.1:8000/app)
# Mounted last so it never overrides the API routes above.
if STATIC_DIR.exists():
    app.mount("/app", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
